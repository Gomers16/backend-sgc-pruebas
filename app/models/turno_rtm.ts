// app/models/turno_rtm.ts
import { DateTime } from 'luxon'
import { BaseModel, column, belongsTo, hasMany, hasOne } from '@adonisjs/lucid/orm'
import { compose } from '@adonisjs/core/helpers'
import { SedeScoped } from '#models/mixins/sede_scoped'
import type { BelongsTo, HasMany, HasOne } from '@adonisjs/lucid/types/relations'

import Usuario from '#models/usuario'
import Sede from '#models/sede'
import Servicio from '#models/servicio'
import Vehiculo from '#models/vehiculo'
import Cliente from '#models/cliente'
import ClaseVehiculo from '#models/clase_vehiculos'
import AgenteCaptacion from '#models/agente_captacion'
import CaptacionDateo from '#models/captacion_dateo'
import FacturacionTicket from '#models/facturacion_ticket'
import Certificacion from '#models/certificacion'
import Conductor from '#models/conductor'
import TurnoLlamado from '#models/turno_llamado'
import type { ResultadoCertificacion } from '#services/segunda_vez_service'

export type TipoVehiculoUI =
  | 'Liviano Particular'
  | 'Liviano Taxi'
  | 'Liviano Público'
  | 'Motocicleta'

export type MedioEntero =
  | 'Fachada'
  | 'Redes Sociales'
  | 'Call Center'
  | 'Asesor Comercial'
  | 'Google ADS'
export type EstadoTurno = 'activo' | 'inactivo' | 'cancelado' | 'finalizado'
export type CanalAtribucion = 'FACHADA' | 'ASESOR' | 'TELE' | 'REDES' | 'GOOGLE_ADS'
export type CanalDateo = 'FACHADA' | 'ASESOR_COMERCIAL' | 'ASESOR_CONVENIO' | 'TELE' | 'REDES'

export default class TurnoRtm extends compose(BaseModel, SedeScoped) {
  public static table = 'turnos_rtms'

  @column({ isPrimary: true })
  declare id: number

  // ── FKs base
  @column({ columnName: 'sede_id' })
  declare sedeId: number
  @belongsTo(() => Sede, { foreignKey: 'sedeId' })
  declare sede: BelongsTo<typeof Sede>

  @column({ columnName: 'funcionario_id' })
  declare funcionarioId: number
  @belongsTo(() => Usuario, { foreignKey: 'funcionarioId' })
  declare usuario: BelongsTo<typeof Usuario>

  // ── Etapas de facturación y certificación
  @column({ columnName: 'facturacion_funcionario_id' })
  declare facturacionFuncionarioId: number | null
  @belongsTo(() => Usuario, { foreignKey: 'facturacionFuncionarioId' })
  declare facturacionFuncionario: BelongsTo<typeof Usuario>

  @column({ columnName: 'certificacion_funcionario_id' })
  declare certificacionFuncionarioId: number | null
  @belongsTo(() => Usuario, { foreignKey: 'certificacionFuncionarioId' })
  declare certificacionFuncionario: BelongsTo<typeof Usuario>

  @column({ columnName: 'servicio_id' })
  declare servicioId: number
  @belongsTo(() => Servicio, { foreignKey: 'servicioId' })
  declare servicio: BelongsTo<typeof Servicio>

  // ── Enlaces opcionales
  @column({ columnName: 'vehiculo_id' })
  declare vehiculoId: number | null
  @belongsTo(() => Vehiculo, { foreignKey: 'vehiculoId' })
  declare vehiculo: BelongsTo<typeof Vehiculo>

  @column({ columnName: 'cliente_id' })
  declare clienteId: number | null
  @belongsTo(() => Cliente, { foreignKey: 'clienteId' })
  declare cliente: BelongsTo<typeof Cliente>

  @column({ columnName: 'clase_vehiculo_id' })
  declare claseVehiculoId: number | null
  @belongsTo(() => ClaseVehiculo, { foreignKey: 'claseVehiculoId' })
  declare claseVehiculo: BelongsTo<typeof ClaseVehiculo>

  @column({ columnName: 'conductor_id' })
  declare conductorId: number | null
  @belongsTo(() => Conductor, { foreignKey: 'conductorId' })
  declare conductor: BelongsTo<typeof Conductor>

  @column({ columnName: 'agente_captacion_id' })
  declare agenteCaptacionId: number | null
  @belongsTo(() => AgenteCaptacion, { foreignKey: 'agenteCaptacionId' })
  declare agenteCaptacion: BelongsTo<typeof AgenteCaptacion>

  @column({ columnName: 'captacion_dateo_id' })
  declare captacionDateoId: number | null
  @belongsTo(() => CaptacionDateo, { foreignKey: 'captacionDateoId' })
  declare captacionDateo: BelongsTo<typeof CaptacionDateo>

  // ── Datos del turno
  @column.dateTime({ columnName: 'fecha', serializeAs: 'fecha' })
  declare fecha: DateTime

  @column({ columnName: 'hora_ingreso' })
  declare horaIngreso: string

  @column({ columnName: 'hora_salida' })
  declare horaSalida: string | null

  @column({ columnName: 'tiempo_servicio' })
  declare tiempoServicio: string | null

  @column({ columnName: 'hora_facturacion' })
  declare horaFacturacion: string | null

  @column({ columnName: 'tiene_facturacion' })
  declare tieneFacturacion: boolean

  @column({ columnName: 'turno_numero' })
  declare turnoNumero: number

  @column({ columnName: 'turno_numero_servicio' })
  declare turnoNumeroServicio: number

  @column({ columnName: 'turno_codigo' })
  declare turnoCodigo: string

  @column()
  declare placa: string

  @column({ columnName: 'tipo_vehiculo' })
  declare tipoVehiculo: TipoVehiculoUI

  @column({
    columnName: 'medio_entero',
    serialize: (value?: MedioEntero | null) => value ?? null,
  })
  declare medioEntero: MedioEntero | null

  @column()
  declare observaciones: string | null

  // ── Campos del dateo
  @column({ columnName: 'dateo_observacion' })
  declare dateoObservacion: string | null

  @column({ columnName: 'dateo_imagen_url' })
  declare dateoImagenUrl: string | null

  @column({
    columnName: 'dateo_canal',
    serialize: (value?: CanalDateo | null) => value ?? null,
  })
  declare dateoCanal: CanalDateo | null

  @column({
    columnName: 'canal_atribucion',
    serialize: (value?: CanalAtribucion | null) => value ?? null,
  })
  declare canalAtribucion: CanalAtribucion | null

  /** 🆕 (migración 1822) Origen de Telemercadeo del turno directo (sin dateo). */
  @column({ columnName: 'telemercadeo_origen_id' })
  declare telemercadeoOrigenId: number | null

  @column()
  declare estado: EstadoTurno

  // ── Cancelación (trazabilidad + motivo obligatorio)
  @column({ columnName: 'motivo_cancelacion' })
  declare motivoCancelacion: string | null

  @column({ columnName: 'cancelado_por_id' })
  declare canceladoPorId: number | null
  @belongsTo(() => Usuario, { foreignKey: 'canceladoPorId' })
  declare canceladoPor: BelongsTo<typeof Usuario>

  @column.dateTime({ columnName: 'cancelado_at' })
  declare canceladoAt: DateTime | null

  // ── 🆕 Campos de recurrencia y recuperación
  /**
   * 🔄 RECURRENTE: el cliente vino hace MENOS de mesesMinimos (ej. < 24 meses)
   * → Comisión reducida (valor_dateo_recurrencia, ej. $4,300)
   */
  @column({ columnName: 'es_recurrente' })
  declare esRecurrente: boolean

  /**
   * 💛 RECUPERACIÓN: el cliente vino hace MÁS de mesesMinimos (ej. >= 24 meses)
   * → Ya estaba en la base pero tardó mucho en regresar
   * → Comisión intermedia (valor_dateo_recuperacion, ej. $8,600)
   */
  @column({ columnName: 'es_recuperacion' })
  declare esRecuperacion: boolean

  // Cuántos meses pasaron desde la última visita de este cliente/conductor
  @column({ columnName: 'meses_desde_ultima_visita' })
  declare mesesDesdeUltimaVisita: number | null

  // ID del turno anterior de referencia (para trazabilidad)
  @column({ columnName: 'ultimo_turno_id' })
  declare ultimoTurnoId: number | null

  // Fecha de ese turno anterior (para mostrar en UI sin hacer JOIN)
  @column.date({ columnName: 'fecha_ultima_visita' })
  declare fechaUltimaVisita: DateTime | null

  // ========== 🆕 AVANCE ==========
  /**
   * es_avance: heredado del dateo al crear el turno.
   * true → caja debe aplicar descuento AVANCE al ticket;
   *        monto_convenio de la comisión queda en $0.
   */
  @column({ columnName: 'es_avance' })
  declare esAvance: boolean
  // ========== FIN AVANCE ==========

  /**
   * Resultado guardado de la evaluación de continuidad de asesor convenio
   * (ver turnos_rtms_controller.ts). NULL cuando no aplica a este turno.
   */
  @column({ columnName: 'estado_continuidad' })
  declare estadoContinuidad: 'CONTINUA' | 'ROTA' | 'SIN_EVIDENCIA' | null

  @column({ columnName: 'reasignado_de_turno_id' })
  declare reasignadoDeTurnoId: number | null

  @column({ columnName: 'rep_general_verificado' })
  declare repGeneralVerificado: boolean

  // ── Segunda vez (ver app/services/segunda_vez_service.ts)
  /** Copia de certificaciones.resultado. NULL = sin resultado (cuenta como aprobado para vigencia). */
  @column({ columnName: 'resultado_certificacion' })
  declare resultadoCertificacion: ResultadoCertificacion | null

  @column.dateTime({ columnName: 'rechazado_at' })
  declare rechazadoAt: DateTime | null

  /** rechazado_at + 360 h. Ventana abierta solo si ahora < este valor. */
  @column.dateTime({ columnName: 'ventana_segunda_vez_hasta' })
  declare ventanaSegundaVezHasta: DateTime | null

  /** TINYINT(1): llega como 0/1 desde mysql2 → evaluar con Boolean(). */
  @column({ columnName: 'es_segunda_vez' })
  declare esSegundaVez: boolean

  /** Turno rechazado que originó esta segunda vez (sin FK en BD). */
  @column({ columnName: 'turno_origen_id' })
  declare turnoOrigenId: number | null

  @column({ columnName: 'segunda_vez_excepcion' })
  declare segundaVezExcepcion: 'FORZADA' | 'NO_APLICADA' | null

  @column({ columnName: 'segunda_vez_excepcion_por_id' })
  declare segundaVezExcepcionPorId: number | null

  @column({ columnName: 'segunda_vez_excepcion_motivo' })
  declare segundaVezExcepcionMotivo: string | null

  // ── WINDOW_BLOCK_CONFIRMABLE (turno creado antes de la ventana previa al
  // vencimiento, con confirmación del operador). Pese al nombre "ventana_rtm",
  // cubre cualquier servicio con vigencia (RTM y SOAT). NULL = sin confirmación.
  @column({ columnName: 'ventana_rtm_confirmada_por_id' })
  declare ventanaRtmConfirmadaPorId: number | null

  @column.dateTime({ columnName: 'ventana_rtm_confirmada_at' })
  declare ventanaRtmConfirmadaAt: DateTime | null

  /** Días que faltaban para vencer la RTM anterior, desde la fecha del turno. */
  @column({ columnName: 'ventana_rtm_dias_antes_vencimiento' })
  declare ventanaRtmDiasAntesVencimiento: number | null

  // ── Timestamps
  @column.dateTime({ autoCreate: true, columnName: 'created_at' })
  declare createdAt: DateTime

  @column.dateTime({ autoCreate: true, autoUpdate: true, columnName: 'updated_at' })
  declare updatedAt: DateTime

  // ── Relaciones de facturación y certificación
  @hasMany(() => FacturacionTicket, { foreignKey: 'turnoId' })
  declare facturacionTickets: HasMany<typeof FacturacionTicket>

  @hasMany(() => Certificacion, { foreignKey: 'turnoId' })
  declare certificaciones: HasMany<typeof Certificacion>

  @hasOne(() => TurnoLlamado, { foreignKey: 'turnoId' })
  declare llamado: HasOne<typeof TurnoLlamado>
}
