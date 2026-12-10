// start/routes.ts
// updated: reporte-caja sin sedeId
import router from '@adonisjs/core/services/router'
import { middleware } from './kernel.js'

// Salud
router.get('/', async () => {
  return { message: 'Bienvenido a la API de Turnos RTM' }
})

// --- API ---
router
  .group(() => {
    /* ========================== AUTENTICACIÓN ========================== */
    router.post('/login', async (ctx) => {
      const { default: AuthController } = await import('#controllers/auth_controller')
      return new AuthController().login(ctx)
    })
    router.post('/forgot-password', async (ctx) => {
      const { default: AuthController } = await import('#controllers/auth_controller')
      return new AuthController().forgotPassword(ctx)
    })
    router.post('/reset-password', async (ctx) => {
      const { default: AuthController } = await import('#controllers/auth_controller')
      return new AuthController().resetPassword(ctx)
    })
    router
      .get('/auth/me', async (ctx) => {
        const { default: AuthController } = await import('#controllers/auth_controller')
        return new AuthController().me(ctx)
      })
      // sedeOpcional: un usuario sin sede igual puede ver su perfil (sede null).
      .use(middleware.auth({ sedeOpcional: true }))

    /* ======================== BÚSQUEDA UNIFICADA ======================= */
    router
      .get('/buscar', async (ctx) => {
        const { default: BusquedasController } = await import('#controllers/busquedas_controller')
        return new BusquedasController().unificada(ctx)
      })
      .use(middleware.auth())

    /* ============================== TURNOS ============================= */
    router
      .get('/turnos-rtm', async (ctx) => {
        const { default: TurnosRtmController } = await import('#controllers/turnos_rtms_controller')
        return new TurnosRtmController().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .get('/turnos-rtm/siguiente-turno', async (ctx) => {
        const { default: TurnosRtmController } = await import('#controllers/turnos_rtms_controller')
        return new TurnosRtmController().siguienteTurno(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .get('/turnos-rtm/export-excel', async (ctx) => {
        const { default: TurnosRtmController } = await import('#controllers/turnos_rtms_controller')
        return new TurnosRtmController().exportExcel(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    router
      .post('/turnos-rtm', async (ctx) => {
        const { default: TurnosRtmController } = await import('#controllers/turnos_rtms_controller')
        return new TurnosRtmController().store(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    // 🆕 (2026-11-30) Selector de Crear/Editar turno con canal Telemercadeo:
    // asesores de Telemercadeo activos de la sede activa y orígenes activos
    // (solo id y nombre). Mismos roles que crear turno.
    router
      .get('/turnos-rtm/telemercadeo/opciones', async (ctx) => {
        const { default: TurnosRtmController } = await import('#controllers/turnos_rtms_controller')
        return new TurnosRtmController().opcionesTelemercadeo(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .post('/turnos-rtm/:id/cerrar', async (ctx) => {
        const { default: TurnosCierreController } = await import(
          '../app/controllers/turnos_cierre_controller.js'
        )
        return new TurnosCierreController().cerrar(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    router
      .get('/turnos-rtm/:id', async (ctx) => {
        const { default: TurnosRtmController } = await import('#controllers/turnos_rtms_controller')
        return new TurnosRtmController().show(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    router
      .put('/turnos-rtm/:id', async (ctx) => {
        const { default: TurnosRtmController } = await import('#controllers/turnos_rtms_controller')
        return new TurnosRtmController().update(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    router
      .put('/turnos-rtm/:id/salida', async (ctx) => {
        const { default: TurnosRtmController } = await import('#controllers/turnos_rtms_controller')
        return new TurnosRtmController().registrarSalida(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    router
      .patch('/turnos-rtm/:id/activar', async (ctx) => {
        const { default: TurnosRtmController } = await import('#controllers/turnos_rtms_controller')
        return new TurnosRtmController().activar(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    router
      .patch('/turnos-rtm/:id/cancelar', async (ctx) => {
        const { default: TurnosRtmController } = await import('#controllers/turnos_rtms_controller')
        return new TurnosRtmController().cancelar(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    router
      .patch('/turnos-rtm/:id/inhabilitar', async (ctx) => {
        const { default: TurnosRtmController } = await import('#controllers/turnos_rtms_controller')
        return new TurnosRtmController().destroy(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    /* ==================== TURNERO (pantalla de sala de espera) ========= */
    router
      .get('/turnos-rtm/pendientes-llamar', async (ctx) => {
        const { default: TurnoLlamadosController } = await import(
          '#controllers/turno_llamados_controller'
        )
        return new TurnoLlamadosController().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    router
      .post('/turnos-rtm/:id/llamar', async (ctx) => {
        const { default: TurnoLlamadosController } = await import(
          '#controllers/turno_llamados_controller'
        )
        return new TurnoLlamadosController().store(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    // ---- Flujo Entregar / No se presentó (segunda sección de
    // TurnosParaLlamar.vue) — mismo patrón de roles que arriba. ----
    router
      .get('/turnos-rtm/en-modulo-pendientes-entrega', async (ctx) => {
        const { default: TurnoLlamadosController } = await import(
          '#controllers/turno_llamados_controller'
        )
        return new TurnoLlamadosController().pendientesEntrega(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    router
      .patch('/turnos-rtm/:id/entregar', async (ctx) => {
        const { default: TurnoLlamadosController } = await import(
          '#controllers/turno_llamados_controller'
        )
        return new TurnoLlamadosController().entregar(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    router
      .patch('/turnos-rtm/:id/no-presentado', async (ctx) => {
        const { default: TurnoLlamadosController } = await import(
          '#controllers/turno_llamados_controller'
        )
        return new TurnoLlamadosController().marcarNoPresentado(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    router
      .patch('/turnos-rtm/:id/volver-a-llamar', async (ctx) => {
        const { default: TurnoLlamadosController } = await import(
          '#controllers/turno_llamados_controller'
        )
        return new TurnoLlamadosController().volverALlamar(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    router
      .patch('/turnos-rtm/:id/llamar-pregunta', async (ctx) => {
        const { default: TurnoLlamadosController } = await import(
          '#controllers/turno_llamados_controller'
        )
        return new TurnoLlamadosController().llamarPregunta(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    // "Preguntar" sobre un turno todavía sin llamar (tabla "Turnos para
    // Llamar"): crea/actualiza su fila como llamado NO oficial — ver
    // turno_llamados_controller.ts::preguntar().
    router
      .post('/turnos-rtm/:id/preguntar', async (ctx) => {
        const { default: TurnoLlamadosController } = await import(
          '#controllers/turno_llamados_controller'
        )
        return new TurnoLlamadosController().preguntar(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    // Pantalla de exhibición del turnero (ahora vive en front-sgc-pruebas,
    // /turnero). SUPER_ADMIN/GERENCIA también pueden abrir esa vista (ver
    // roles en el router del frontend), así que este endpoint de datos tiene
    // que aceptar los mismos roles — si no, la pantalla carga pero
    // useTurnos.ts recibe 403 y se queda en blanco sin ningún aviso.
    router
      .get('/turnero/cola', async (ctx) => {
        const { default: TurnoLlamadosController } = await import(
          '#controllers/turno_llamados_controller'
        )
        return new TurnoLlamadosController().colaTurnero(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['TURNERO', 'SUPER_ADMIN', 'GERENCIA'] }),
      ])

    /* ---- Multimedia del panel de publicidad (ConfiguracionTurnero.vue) ----
       Lectura: también TURNERO, porque la pantalla de exhibición necesita
       leer el catálogo. Escritura: solo SUPER_ADMIN/GERENCIA. */
    router
      .get('/turnero/multimedia', async (ctx) => {
        const { default: TurneroMultimediaController } = await import(
          '#controllers/turnero_multimedia_controller'
        )
        return new TurneroMultimediaController().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TURNERO'] }),
      ])

    router
      .post('/turnero/multimedia', async (ctx) => {
        const { default: TurneroMultimediaController } = await import(
          '#controllers/turnero_multimedia_controller'
        )
        return new TurneroMultimediaController().store(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .patch('/turnero/multimedia/:id', async (ctx) => {
        const { default: TurneroMultimediaController } = await import(
          '#controllers/turnero_multimedia_controller'
        )
        return new TurneroMultimediaController().update(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .delete('/turnero/multimedia/:id', async (ctx) => {
        const { default: TurneroMultimediaController } = await import(
          '#controllers/turnero_multimedia_controller'
        )
        return new TurneroMultimediaController().destroy(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    /* ---- Mensajes de la cinta (ticker) — mismo patrón de roles ---- */
    router
      .get('/turnero/ticker', async (ctx) => {
        const { default: TurneroMensajesTickerController } = await import(
          '#controllers/turnero_mensajes_ticker_controller'
        )
        return new TurneroMensajesTickerController().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TURNERO'] }),
      ])

    router
      .post('/turnero/ticker', async (ctx) => {
        const { default: TurneroMensajesTickerController } = await import(
          '#controllers/turnero_mensajes_ticker_controller'
        )
        return new TurneroMensajesTickerController().store(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .patch('/turnero/ticker/:id', async (ctx) => {
        const { default: TurneroMensajesTickerController } = await import(
          '#controllers/turnero_mensajes_ticker_controller'
        )
        return new TurneroMensajesTickerController().update(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .delete('/turnero/ticker/:id', async (ctx) => {
        const { default: TurneroMensajesTickerController } = await import(
          '#controllers/turnero_mensajes_ticker_controller'
        )
        return new TurneroMensajesTickerController().destroy(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    /* =========================== REP GENERAL RTM ======================= */
    router
      .post('/rtm/rep-general/import', async (ctx) => {
        const { default: RepGeneralImportController } = await import(
          '#controllers/rep_general_imports_controller'
        )
        return new RepGeneralImportController().import(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    /* ===================== IMPORTACIÓN BOGOTÁ (otras sedes) ============ */
    // Base histórica de una sede distinta de Ibagué (formato de Bogotá).
    router
      .post('/rtm/importar-bogota/preview', async (ctx) => {
        const { default: ImportacionBogotaController } = await import(
          '#controllers/importacion_bogota_controller'
        )
        return new ImportacionBogotaController().preview(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    router
      .post('/rtm/importar-bogota/lote', async (ctx) => {
        const { default: ImportacionBogotaController } = await import(
          '#controllers/importacion_bogota_controller'
        )
        return new ImportacionBogotaController().lote(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'] }),
      ])

    /* ============================== USUARIOS =========================== */
    router
      .get('/usuarios', async (ctx) => {
        const { default: UsuariosController } = await import('#controllers/usuarios_controller')
        return new UsuariosController().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO', 'OPERATIVO_TURNOS'],
        }), // 👈 agregado
      ])

    router
      .post('/usuarios', async (ctx) => {
        const { default: UsuariosController } = await import('#controllers/usuarios_controller')
        return new UsuariosController().store(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
      ])

    router
      .get('/usuarios/:id', async (ctx) => {
        const { default: UsuariosController } = await import('#controllers/usuarios_controller')
        return new UsuariosController().show(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'usuario', param: 'id' }),
      ])

    router
      .put('/usuarios/:id', async (ctx) => {
        const { default: UsuariosController } = await import('#controllers/usuarios_controller')
        return new UsuariosController().update(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'usuario', param: 'id' }),
      ])

    router
      .delete('/usuarios/:id', async (ctx) => {
        const { default: UsuariosController } = await import('#controllers/usuarios_controller')
        return new UsuariosController().destroy(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] }), // Solo admin y gerencia pueden eliminar
        middleware.registroEnSede({ tipo: 'usuario', param: 'id' }),
      ])

    router
      .post('/usuarios/:id/upload-photo', async (ctx) => {
        const { default: UsuariosController } = await import('#controllers/usuarios_controller')
        return new UsuariosController().uploadProfilePicture(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'usuario', param: 'id' }),
      ])
    /* ============================== SELECTORES ========================= */
    const selectors = [
      { path: 'roles', controller: '#controllers/roles_controller' },
      { path: 'razones-sociales', controller: '#controllers/razones_sociales_controller' },
      { path: 'sedes', controller: '#controllers/sedes_controller' },
      { path: 'entidades-saluds', controller: '#controllers/entidades_saluds_controller' },
      { path: 'servicios', controller: '#controllers/servicios_controller' },
      { path: 'ciudades', controller: '#controllers/ciudades_controller' },
      { path: 'cargos', controller: '#controllers/cargos_controller' },
    ] as const

    // Multi-sede Fase 0: los selectores exigen sesión (ninguna pantalla los
    // usa antes del login).
    for (const { path, controller } of selectors) {
      router
        .get(`/${path}`, async (ctx) => {
          const { default: Ctrl } = await import(controller)
          return new Ctrl().index(ctx)
        })
        .use(middleware.auth())
    }

    router
      .get('/razones-sociales/:id/usuarios', async (ctx) => {
        const { default: Ctrl } = await import('#controllers/razones_sociales_controller')
        return new Ctrl().usuarios(ctx)
      })
      .use(middleware.auth())

    /* ============================ ENTIDADES SALUD ====================== */
    router
      .get('/entidades-salud/:id', async (ctx) => {
        const { default: EntidadesSaludsController } = await import(
          '#controllers/entidades_saluds_controller'
        )
        return new EntidadesSaludsController().show(ctx)
      })
      .use(middleware.auth())

    /* =============================== CONTRATOS ========================= */
    router
      .get('/contratos', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
      ])

    router
      .get('/usuarios/:usuarioId/contratos', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().getContratosUsuario(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'usuario', param: 'usuarioId' }),
      ])

    router
      .post('/contratos', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().store(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
      ])

    router
      .post('/contratos/anexar-fisico', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().anexarFisico(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
      ])

    router
      .get('/contratos/:id', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().show(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'id' }),
      ])

    router
      .patch('/contratos/:id', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().update(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'id' }),
      ])

    router
      .delete('/contratos/:id', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().destroy(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'id' }),
      ])

    router
      .get('/contratos/:id/archivo', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().descargarArchivo(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'id' }),
      ])

    router
      .get('/contratos/:id/archivo/meta', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().getArchivoContratoMeta(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'id' }),
      ])

    router
      .delete('/contratos/:id/archivo', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().eliminarArchivoContrato(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'id' }),
      ])

    router
      .get('/contratos/:id/recomendacion/archivo', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().getRecomendacionMedicaMeta(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'id' }),
      ])

    router
      .post('/contratos/:id/recomendacion/archivo', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().subirRecomendacionMedica(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'id' }),
      ])

    router
      .delete('/contratos/:id/recomendacion/archivo', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().eliminarRecomendacionMedica(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'id' }),
      ])

    router
      .get('/contratos/:id/recomendacion/descargar', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().descargarRecomendacionMedica(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'id' }),
      ])

    router
      .get('/contratos/:id/afiliacion/:tipo/archivo', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().getAfiliacionArchivo(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'id' }),
      ])

    router
      .post('/contratos/:id/afiliacion/:tipo/archivo', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().subirAfiliacionArchivo(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'id' }),
      ])

    router
      .delete('/contratos/:id/afiliacion/:tipo/archivo', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().eliminarAfiliacionArchivo(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'id' }),
      ])

    router
      .group(() => {
        router.get('/', async (ctx) => {
          const { default: ContratoPasosController } = await import(
            '#controllers/contrato_pasos_controller'
          )
          return new ContratoPasosController().index(ctx)
        })
        router.post('/', async (ctx) => {
          const { default: ContratoPasosController } = await import(
            '#controllers/contrato_pasos_controller'
          )
          return new ContratoPasosController().store(ctx)
        })
        router.get('/:id', async (ctx) => {
          const { default: ContratoPasosController } = await import(
            '#controllers/contrato_pasos_controller'
          )
          return new ContratoPasosController().show(ctx)
        })
        router.put('/:id', async (ctx) => {
          const { default: ContratoPasosController } = await import(
            '#controllers/contrato_pasos_controller'
          )
          return new ContratoPasosController().update(ctx)
        })
        router.delete('/:id', async (ctx) => {
          const { default: ContratoPasosController } = await import(
            '#controllers/contrato_pasos_controller'
          )
          return new ContratoPasosController().destroy(ctx)
        })
      })
      .prefix('/contratos/:contratoId/pasos')
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'contratoId' }),
      ])

    router
      .group(() => {
        router.get('/', async (ctx) => {
          const { default: ContratoEventoController } = await import(
            '#controllers/contrato_evento_controller'
          )
          return new ContratoEventoController().index(ctx)
        })
        router.post('/', async (ctx) => {
          const { default: ContratoEventoController } = await import(
            '#controllers/contrato_evento_controller'
          )
          return new ContratoEventoController().store(ctx)
        })
        router.put('/:id', async (ctx) => {
          const { default: ContratoEventoController } = await import(
            '#controllers/contrato_evento_controller'
          )
          return new ContratoEventoController().update(ctx)
        })
        router.delete('/:id', async (ctx) => {
          const { default: ContratoEventoController } = await import(
            '#controllers/contrato_evento_controller'
          )
          return new ContratoEventoController().destroy(ctx)
        })
      })
      .prefix('/contratos/:contratoId/eventos')
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'contratoId' }),
      ])

    router
      .group(() => {
        router.get('/', async (ctx) => {
          const { default: ContratoCambiosController } = await import(
            '#controllers/contrato_cambios_controller'
          )
          return new ContratoCambiosController().index(ctx)
        })
        router.post('/', async (ctx) => {
          const { default: ContratoCambiosController } = await import(
            '#controllers/contrato_cambios_controller'
          )
          return new ContratoCambiosController().store(ctx)
        })
      })
      .prefix('/contratos/:contratoId/cambios')
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'contratoId' }),
      ])

    router
      .post('/contratos/:contratoId/salarios', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().storeSalario(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'contratoId' }),
      ])

    router
      .get('/contratos/:contratoId/salarios', async (ctx) => {
        const { default: ContratosController } = await import('#controllers/contratos_controller')
        return new ContratosController().listSalarios(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'TALENTO_HUMANO'] }),
        middleware.registroEnSede({ tipo: 'contrato', param: 'contratoId' }),
      ])
    /* =============================== CIUDADES ========================== */
    router
      .get('/ciudades/:id', async (ctx) => {
        const { default: CiudadesController } = await import('#controllers/ciudades_controller')
        return new CiudadesController().show(ctx)
      })
      .use(middleware.auth())

    // Multi-sede Fase 0: clases de vehículo, clientes y vehículos exigen
    // sesión (antes eran públicas). Todo el front las llama vía http.ts, que
    // ya manda el token.
    router
      .group(() => {
        /* ========================= CLASES DE VEHÍCULO ====================== */
        router.get('/clases-vehiculo', async (ctx) => {
          const { default: ClasesVehiculosController } = await import(
            '#controllers/clases_vehiculos_controller'
          )
          return new ClasesVehiculosController().index(ctx)
        })
        router.get('/clases-vehiculo/:id', async (ctx) => {
          const { default: ClasesVehiculosController } = await import(
            '#controllers/clases_vehiculos_controller'
          )
          return new ClasesVehiculosController().show(ctx)
        })
        // Catálogo global: escribir solo SUPER_ADMIN y GERENCIA.
        router
          .post('/clases-vehiculo', async (ctx) => {
            const { default: ClasesVehiculosController } = await import(
              '#controllers/clases_vehiculos_controller'
            )
            return new ClasesVehiculosController().store(ctx)
          })
          .use(middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] }))
        router
          .put('/clases-vehiculo/:id', async (ctx) => {
            const { default: ClasesVehiculosController } = await import(
              '#controllers/clases_vehiculos_controller'
            )
            return new ClasesVehiculosController().update(ctx)
          })
          .use(middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] }))
        router
          .delete('/clases-vehiculo/:id', async (ctx) => {
            const { default: ClasesVehiculosController } = await import(
              '#controllers/clases_vehiculos_controller'
            )
            return new ClasesVehiculosController().destroy(ctx)
          })
          .use(middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] }))

        /* ================================ CLIENTES ========================= */
        router.get('/clientes', async (ctx) => {
          const { default: ClientesController } = await import('#controllers/clientes_controller')
          return new ClientesController().index(ctx)
        })
        router.get('/clientes/:id', async (ctx) => {
          const { default: ClientesController } = await import('#controllers/clientes_controller')
          return new ClientesController().show(ctx)
        })
        router.post('/clientes', async (ctx) => {
          const { default: ClientesController } = await import('#controllers/clientes_controller')
          return new ClientesController().store(ctx)
        })
        router.put('/clientes/:id', async (ctx) => {
          const { default: ClientesController } = await import('#controllers/clientes_controller')
          return new ClientesController().update(ctx)
        })
        router.delete('/clientes/:id', async (ctx) => {
          const { default: ClientesController } = await import('#controllers/clientes_controller')
          return new ClientesController().destroy(ctx)
        })

        router.get('/clientes/:id/detalle', async (ctx) => {
          const { default: ClientesController } = await import('#controllers/clientes_controller')
          return new ClientesController().detalle(ctx)
        })
        router.get('/clientes/:id/historial', async (ctx) => {
          const { default: ClientesController } = await import('#controllers/clientes_controller')
          return new ClientesController().historial(ctx)
        })

        /* ================================ VEHÍCULOS ======================== */
        router.get('/vehiculos', async (ctx) => {
          const { default: VehiculosController } = await import('#controllers/vehiculos_controller')
          return new VehiculosController().index(ctx)
        })
        router.get('/vehiculos/:id', async (ctx) => {
          const { default: VehiculosController } = await import('#controllers/vehiculos_controller')
          return new VehiculosController().show(ctx)
        })
        router.post('/vehiculos', async (ctx) => {
          const { default: VehiculosController } = await import('#controllers/vehiculos_controller')
          return new VehiculosController().store(ctx)
        })
        router.put('/vehiculos/:id', async (ctx) => {
          const { default: VehiculosController } = await import('#controllers/vehiculos_controller')
          return new VehiculosController().update(ctx)
        })
        router.delete('/vehiculos/:id', async (ctx) => {
          const { default: VehiculosController } = await import('#controllers/vehiculos_controller')
          return new VehiculosController().destroy(ctx)
        })
      })
      .use(middleware.auth())
    /* =========================== TELEMERCADEO ========================== */
    // Cola (solo lectura), gestiones del asesor (solo agentes
    // ASESOR_TELEMERCADEO registran; se valida en el controlador), y control
    // de gerencia (metas, resumen, Excel, extras, configuración).
    {
      const tele = async () => {
        const { default: TelemercadeoController } = await import(
          '#controllers/telemercadeo_controller'
        )
        return new TelemercadeoController()
      }
      const lectura = [
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'COMERCIAL'] }),
      ]
      const soloAsesor = [middleware.auth(), middleware.checkRole({ roles: ['COMERCIAL'] })]
      const control = [
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] }),
      ]
      // Mismos roles que /captacion-dateos/config/max-redateos.
      const configLectura = [
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ]
      const ID = /^[0-9]+$/

      router.get('/telemercadeo/cola', async (ctx) => (await tele()).cola(ctx)).use(lectura)
      router
        .get('/telemercadeo/catalogos', async (ctx) => (await tele()).catalogos(ctx))
        .use(lectura)

      router
        .get('/telemercadeo/gestiones', async (ctx) => (await tele()).gestiones(ctx))
        .use(lectura)
      router
        .post('/telemercadeo/gestiones', async (ctx) => (await tele()).registrar(ctx))
        .use(soloAsesor)
      router
        .get('/telemercadeo/gestiones/:id', async (ctx) => (await tele()).gestion(ctx))
        .where('id', ID)
        .use(lectura)
      router
        .get('/telemercadeo/gestiones/:id/evidencia', async (ctx) => (await tele()).evidencia(ctx))
        .where('id', ID)
        .use(lectura)
      router
        .get('/telemercadeo/seguimiento', async (ctx) => (await tele()).seguimiento(ctx))
        .use(lectura)
      router
        .get('/telemercadeo/mi-resumen', async (ctx) => (await tele()).miResumen(ctx))
        .use(soloAsesor)

      router.get('/telemercadeo/resumen', async (ctx) => (await tele()).resumen(ctx)).use(control)
      router
        .get('/telemercadeo/resumen/excel', async (ctx) => (await tele()).resumenExcel(ctx))
        .use(control)
      router.get('/telemercadeo/asesores', async (ctx) => (await tele()).asesores(ctx)).use(control)
      router.get('/telemercadeo/metas', async (ctx) => (await tele()).metas(ctx)).use(control)
      router
        .put('/telemercadeo/metas', async (ctx) => (await tele()).guardarMetas(ctx))
        .use(control)
      router
        .post('/telemercadeo/metas/copiar', async (ctx) => (await tele()).copiarMetas(ctx))
        .use(control)
      router
        .post('/telemercadeo/ciclos/:id/autorizar-extra', async (ctx) =>
          (await tele()).autorizarExtra(ctx)
        )
        .where('id', ID)
        .use(control)

      router
        .get('/telemercadeo/config/max-seguimientos', async (ctx) => (await tele()).configGet(ctx))
        .use(configLectura)
      router
        .post('/telemercadeo/config/max-seguimientos', async (ctx) =>
          (await tele()).configUpsert(ctx)
        )
        .use(control)
      router
        .get('/telemercadeo/config/max-seguimientos/asesores', async (ctx) =>
          (await tele()).configAsesoresIndex(ctx)
        )
        .use(configLectura)
      router
        .post('/telemercadeo/config/max-seguimientos/asesores', async (ctx) =>
          (await tele()).configAsesoresUpsert(ctx)
        )
        .use(control)
      router
        .delete('/telemercadeo/config/max-seguimientos/asesores/:id', async (ctx) =>
          (await tele()).configAsesoresDelete(ctx)
        )
        .where('id', ID)
        .use(control)
    }

    /* ========================= AGENTES CAPTACIÓN ======================= */

    router
      .get('/agentes-captacion', async (ctx) => {
        const { default: AgentesCaptacionController } = await import(
          '#controllers/agentes_captacion_controller'
        )
        return new AgentesCaptacionController().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .get('/agentes-captacion/light', async (ctx) => {
        const { default: AgentesCaptacionController } = await import(
          '#controllers/agentes_captacion_controller'
        )
        return new AgentesCaptacionController().light(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }), // ✅ AGREGADO COMERCIAL
      ])
    // ❌ CONTABILIDAD NO puede ver /me (no tiene agente asignado)
    router
      .get('/agentes-captacion/me', async (ctx) => {
        const { default: AgentesCaptacionController } = await import(
          '#controllers/agentes_captacion_controller'
        )
        return new AgentesCaptacionController().me(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'COMERCIAL'] }),
      ])

    // ✅ CONTABILIDAD SÍ puede ver fichas individuales de asesores
    router
      .get('/agentes-captacion/:id', async (ctx) => {
        const { default: AgentesCaptacionController } = await import(
          '#controllers/agentes_captacion_controller'
        )
        return new AgentesCaptacionController().show(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .post('/agentes-captacion', async (ctx) => {
        const { default: AgentesCaptacionController } = await import(
          '#controllers/agentes_captacion_controller'
        )
        return new AgentesCaptacionController().store(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .put('/agentes-captacion/:id', async (ctx) => {
        const { default: AgentesCaptacionController } = await import(
          '#controllers/agentes_captacion_controller'
        )
        return new AgentesCaptacionController().update(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .delete('/agentes-captacion/:id', async (ctx) => {
        const { default: AgentesCaptacionController } = await import(
          '#controllers/agentes_captacion_controller'
        )
        return new AgentesCaptacionController().destroy(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    // ✅ CONTABILIDAD SÍ puede ver resumen de asesor
    router
      .get('/agentes-captacion/:id/resumen', async (ctx) => {
        const { default: AgentesCaptacionController } = await import(
          '#controllers/agentes_captacion_controller'
        )
        return new AgentesCaptacionController().resumen(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    // ✅ CONTABILIDAD SÍ puede ver prospectos de asesor
    router
      .get('/agentes-captacion/:id/prospectos', async (ctx) => {
        const { default: AgentesCaptacionController } = await import(
          '#controllers/agentes_captacion_controller'
        )
        return new AgentesCaptacionController().prospectos(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .get('/agentes-captacion/by-user/:userId', async (ctx) => {
        const { default: AgentesCaptacionController } = await import(
          '#controllers/agentes_captacion_controller'
        )
        return new AgentesCaptacionController().byUser(ctx)
      })
      .where('userId', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    // ✅ Dateos del asesor con comisión ya calculada/unida por el backend
    // (reemplaza el cruce manual listDateos + listComisiones del frontend)
    router
      .get('/agentes-captacion/:id/dateos-comisiones', async (ctx) => {
        const { default: AgentesCaptacionController } = await import(
          '#controllers/agentes_captacion_controller'
        )
        return new AgentesCaptacionController().dateosComisiones(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    // ✅ CONTABILIDAD SÍ puede ver convenios de asesor
    router
      .get('/agentes-captacion/:id/convenios', async (ctx) => {
        const { default: AgentesConveniosController } = await import(
          '#controllers/agentes_convenios_controller'
        )
        return new AgentesConveniosController().listByAsesor(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])
    /* ============================== DATEOS ============================= */

    router
      .get('/captacion-dateos', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .get('/captacion-dateos/verificar-placa', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().verificarPlaca(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    // ⏱ Configuración de horas de exclusividad del dateo (buildReserva)
    router
      .get('/captacion-dateos/config/exclusividad', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().exclusividadConfigGet(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .post('/captacion-dateos/config/exclusividad', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().exclusividadConfigUpsert(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    // 🆕 Configuración de máximo de re-dateos (global + override por asesor)
    router
      .get('/captacion-dateos/config/max-redateos', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().maxRedateosConfigGet(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .post('/captacion-dateos/config/max-redateos', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().maxRedateosConfigUpsert(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .get('/captacion-dateos/config/max-redateos/asesores', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().maxRedateosAsesoresIndex(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .post('/captacion-dateos/config/max-redateos/asesores', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().maxRedateosAsesoresUpsert(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .delete('/captacion-dateos/config/max-redateos/asesores/:id', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().maxRedateosAsesoresDelete(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .get('/captacion-dateos/:id', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().show(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    // ❌ CONTABILIDAD NO puede crear dateos
    router
      .post('/captacion-dateos', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().store(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'COMERCIAL'] }),
      ])

    // ❌ CONTABILIDAD NO puede verificar vencidos
    router
      .post('/captacion-dateos/verificar-vencidos', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().verificarVencidos(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'COMERCIAL'] }),
      ])

    // 🆕 Re-datear con evidencia: SUPER_ADMIN/GERENCIA acceso directo,
    // COMERCIAL solo si es el dueño del dateo (validado dentro del controller).
    router
      .post('/captacion-dateos/:id/redatear', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().redatear(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'COMERCIAL'] }),
      ])

    // 🆕 Historial de re-dateos de un dateo
    router
      .get('/captacion-dateos/:id/redateos', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().redateos(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'],
        }),
      ])

    router
      .put('/captacion-dateos/:id', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().update(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .delete('/captacion-dateos/:id', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().destroy(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .post('/captacion-dateos/auto-convenio', async (ctx) => {
        const { default: CaptacionUtilController } = await import(
          '#controllers/captacion_util_controller'
        )
        return new CaptacionUtilController().crearAutoPorConvenio(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])
    router
      .patch('/captacion-dateos/:id/avance', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().toggleAvance(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'COMERCIAL'] }),
      ])

    router
      .get('/captacion-dateos/:id/comprobante-avance', async (ctx) => {
        const { default: CaptacionDateosController } = await import(
          '#controllers/captacion_dateos_controller'
        )
        return new CaptacionDateosController().servirComprobanteAvance(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'],
        }),
      ])
    /* =============================== PROSPECTOS ======================== */

    router
      .get('/prospectos', async (ctx) => {
        const { default: ProspectosController } = await import('#controllers/prospectos_controller')
        return new ProspectosController().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .post('/prospectos', async (ctx) => {
        const { default: ProspectosController } = await import('#controllers/prospectos_controller')
        return new ProspectosController().store(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .get('/prospectos/:id', async (ctx) => {
        const { default: ProspectosController } = await import('#controllers/prospectos_controller')
        return new ProspectosController().show(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .put('/prospectos/:id', async (ctx) => {
        const { default: ProspectosController } = await import('#controllers/prospectos_controller')
        return new ProspectosController().update(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .patch('/prospectos/:id', async (ctx) => {
        const { default: ProspectosController } = await import('#controllers/prospectos_controller')
        return new ProspectosController().update(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .post('/prospectos/:id/asignar', async (ctx) => {
        const { default: ProspectosController } = await import('#controllers/prospectos_controller')
        return new ProspectosController().asignar(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .post('/prospectos/:id/retirar', async (ctx) => {
        const { default: ProspectosController } = await import('#controllers/prospectos_controller')
        return new ProspectosController().retirar(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .post('/prospectos/:id/datear', async (ctx) => {
        const { default: ProspectosController } = await import('#controllers/prospectos_controller')
        return new ProspectosController().datear(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .get('/asesores/:id/resumen', async (ctx) => {
        const { default: ProspectosController } = await import('#controllers/prospectos_controller')
        return new ProspectosController().resumenByAsesor(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .get('/prospectos/by-placa', async (ctx) => {
        const { default: ProspectosController } = await import('#controllers/prospectos_controller')
        return new ProspectosController().findByPlaca(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .get('/prospectos/asesor/:id/list', async (ctx) => {
        const { default: ProspectosController } = await import('#controllers/prospectos_controller')
        return new ProspectosController().listByAsesor(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])
    /* =============================== CONVENIOS ========================= */

    router
      .get('/convenios/buscar-por-nombre', async (ctx) => {
        const { default: ConveniosController } = await import('#controllers/convenios_controller')
        return new ConveniosController().buscarPorNombre(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'],
        }),
      ])

    router
      .get('/convenios/asignados', async (ctx) => {
        const { default: ConveniosController } = await import('#controllers/convenios_controller')
        return new ConveniosController().asignadosPorAsesor(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .get('/convenios/light', async (ctx) => {
        const { default: ConveniosController } = await import('#controllers/convenios_controller')
        return new ConveniosController().light(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }), // ✅ AGREGADO
      ])

    router
      .get('/convenios', async (ctx) => {
        const { default: ConveniosController } = await import('#controllers/convenios_controller')
        return new ConveniosController().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }), // ✅ AGREGADO
      ])

    router
      .post('/convenios', async (ctx) => {
        const { default: ConveniosController } = await import('#controllers/convenios_controller')
        return new ConveniosController().store(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .get('/convenios/:id', async (ctx) => {
        const { default: ConveniosController } = await import('#controllers/convenios_controller')
        return new ConveniosController().show(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .patch('/convenios/:id', async (ctx) => {
        const { default: ConveniosController } = await import('#controllers/convenios_controller')
        return new ConveniosController().update(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    // 👇 AGREGAR ESTA RUTA PUT
    router
      .put('/convenios/:id', async (ctx) => {
        const { default: ConveniosController } = await import('#controllers/convenios_controller')
        return new ConveniosController().update(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .get('/convenios/:id/asesor-activo', async (ctx) => {
        const { default: ConveniosController } = await import('#controllers/convenios_controller')
        return new ConveniosController().asesorActivo(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'],
        }),
      ])

    router
      .post('/convenios/:id/asignar', async (ctx) => {
        const { default: ConveniosController } = await import('#controllers/convenios_controller')
        return new ConveniosController().asignarAsesor(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .post('/convenios/:id/retirar', async (ctx) => {
        const { default: ConveniosController } = await import('#controllers/convenios_controller')
        return new ConveniosController().retirarAsesor(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])
    /* =============================== COMISIONES ======================== */

    router
      .get('/comisiones/config', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().configsIndex(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .post('/comisiones/config', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().configsUpsert(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .patch('/comisiones/config/:id', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().configsUpdate(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .delete('/comisiones/config/:id', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().configsDestroy(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    // Simulador (dry-run) — misma protección que /comisiones/config, no crea nada
    router
      .post('/comisiones/simular', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().simularComision(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .get('/comisiones', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'],
        }),
      ])

    router
      .get('/comisiones/resumen', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().resumen(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'],
        }),
      ])

    router
      .post('/comisiones', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().store(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'],
        }),
      ])

    router
      .get('/comisiones/metas-mensuales', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().metasMensuales(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'],
        }),
      ])

    router
      .get('/comisiones/metas', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().metasIndex(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .post('/comisiones/metas', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().metasUpsert(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .patch('/comisiones/metas/:id', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().metasUpdate(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .delete('/comisiones/metas/:id', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().metasDestroy(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    /* ============== 🔄 CONFIGURACIÓN DE RECURRENCIAS (NUEVO) ============== */

    // Configuración global
    router
      .get('/comisiones/recurrencia/config/global', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().recurrenciaConfigGlobalGet(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .post('/comisiones/recurrencia/config/global', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().recurrenciaConfigGlobalUpsert(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    // Configuración por asesor
    router
      .get('/comisiones/recurrencia/config/asesores', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().recurrenciaConfigAsesoresIndex(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .post('/comisiones/recurrencia/config/asesores', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().recurrenciaConfigAsesoresUpsert(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .delete('/comisiones/recurrencia/config/asesores/:id', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().recurrenciaConfigAsesoresDelete(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    /* ============== FIN CONFIGURACIÓN DE RECURRENCIAS ============== */

    router
      .get('/comisiones/:id', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().show(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])
    router
      .patch('/comisiones/:id/editar', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().editar(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])
    router
      .patch('/comisiones/:id/valores', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().actualizarValores(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .post('/comisiones/:id/aprobar', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().aprobar(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .post('/comisiones/:id/pagar', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().pagar(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .post('/comisiones/:id/anular', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().anular(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .post('/comisiones/pagar-masivo', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().pagarMasivo(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .get('/comisiones/resumen-por-asesor', async (ctx) => {
        const { default: ComisionesController } = await import('#controllers/comisiones_controller')
        return new ComisionesController().resumenPorAsesor(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    /* =============================== CONTINUIDAD ======================== */

    router
      .get('/continuidad/buscar', async (ctx) => {
        const { default: ContinuidadOverridesController } = await import(
          '#controllers/continuidad_overrides_controller'
        )
        return new ContinuidadOverridesController().buscar(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .post('/continuidad/overrides', async (ctx) => {
        const { default: ContinuidadOverridesController } = await import(
          '#controllers/continuidad_overrides_controller'
        )
        return new ContinuidadOverridesController().store(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    /* =============================== DESCUENTOS ======================== */

    router
      .get('/descuentos', async (ctx) => {
        const { default: DescuentosController } = await import('#controllers/descuentos_controller')
        return new DescuentosController().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'],
        }),
      ])

    router
      .get('/descuentos/activos', async (ctx) => {
        const { default: DescuentosController } = await import('#controllers/descuentos_controller')
        return new DescuentosController().activos(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL', 'OPERATIVO_TURNOS'], // 👈 agregado
        }),
      ])
    router
      .get('/descuentos/historial', async (ctx) => {
        const { default: DescuentosController } = await import('#controllers/descuentos_controller')
        return new DescuentosController().historial(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'],
        }),
      ])

    router
      .get('/descuentos/:id', async (ctx) => {
        const { default: DescuentosController } = await import('#controllers/descuentos_controller')
        return new DescuentosController().show(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'],
        }),
      ])

    router
      .post('/descuentos', async (ctx) => {
        const { default: DescuentosController } = await import('#controllers/descuentos_controller')
        return new DescuentosController().store(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'],
        }),
      ])

    router
      .put('/descuentos/:id', async (ctx) => {
        const { default: DescuentosController } = await import('#controllers/descuentos_controller')
        return new DescuentosController().update(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'],
        }),
      ])

    router
      .delete('/descuentos/:id', async (ctx) => {
        const { default: DescuentosController } = await import('#controllers/descuentos_controller')
        return new DescuentosController().destroy(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA'],
        }),
      ])
    /* ============================ FACTURACIÓN ========================== */

    router
      .get('/facturacion/tickets', async (ctx) => {
        const { default: Facturacion } = await import('#controllers/facturacion_tickets_controller')
        return new Facturacion().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'OPERATIVO_TURNOS'],
        }),
      ])

    // 🆕 Historial: exportar a Excel con los mismos filtros del listado
    router
      .get('/facturacion/tickets/exportar', async (ctx) => {
        const { default: Facturacion } = await import('#controllers/facturacion_tickets_controller')
        return new Facturacion().exportar(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'OPERATIVO_TURNOS'],
        }),
      ])

    router
      .get('/facturacion/tickets/:id', async (ctx) => {
        const { default: Facturacion } = await import('#controllers/facturacion_tickets_controller')
        return new Facturacion().show(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'OPERATIVO_TURNOS'],
        }),
      ])

    router
      .get('/facturacion/tickets/hash-exists/:hash', async (ctx) => {
        const { default: Facturacion } = await import('#controllers/facturacion_tickets_controller')
        return new Facturacion().hashExists(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'OPERATIVO_TURNOS'],
        }),
      ])

    router
      .get('/facturacion/tickets/duplicados', async (ctx) => {
        const { default: Facturacion } = await import('#controllers/facturacion_tickets_controller')
        return new Facturacion().checkDuplicados(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'OPERATIVO_TURNOS'],
        }),
      ])
    // 🆕 Consecutivo del descuento: verificación en vivo mientras caja digita
    router
      .get('/facturacion/tickets/consecutivo-descuento/verificar', async (ctx) => {
        const { default: Facturacion } = await import('#controllers/facturacion_tickets_controller')
        return new Facturacion().verificarConsecutivoDescuento(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'OPERATIVO_TURNOS'],
        }),
      ])
    // 🆕 Corrección del consecutivo del descuento en un ticket CONFIRMADA (con registro)
    router
      .patch('/facturacion/tickets/:id/consecutivo-descuento', async (ctx) => {
        const { default: Facturacion } = await import('#controllers/facturacion_tickets_controller')
        return new Facturacion().corregirConsecutivoDescuento(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA'],
        }),
      ])

    router
      .post('/facturacion/tickets', async (ctx) => {
        const { default: Facturacion } = await import('#controllers/facturacion_tickets_controller')
        return new Facturacion().store(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'],
        }),
      ])

    router
      .post('/facturacion/tickets/:id/reocr', async (ctx) => {
        const { default: Facturacion } = await import('#controllers/facturacion_tickets_controller')
        return new Facturacion().reocr(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'OPERATIVO_TURNOS'],
        }),
      ])

    router
      .patch('/facturacion/tickets/:id', async (ctx) => {
        const { default: Facturacion } = await import('#controllers/facturacion_tickets_controller')
        return new Facturacion().update(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'OPERATIVO_TURNOS'],
        }),
      ])

    router
      .post('/facturacion/tickets/:id/confirmar', async (ctx) => {
        const { default: Facturacion } = await import('#controllers/facturacion_tickets_controller')
        return new Facturacion().confirmar(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'OPERATIVO_TURNOS'],
        }),
      ])
    router
      .get('/facturacion/tickets/:id/imagen', async (ctx) => {
        const { default: Facturacion } = await import('#controllers/facturacion_tickets_controller')
        return new Facturacion().servirImagen(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'OPERATIVO_TURNOS'],
        }),
      ])

    // 🆕 Documentos verificación INFORMATIVO_POLICIA
    router
      .post('/facturacion/tickets/:id/documentos-policia', async (ctx) => {
        const { default: Facturacion } = await import('#controllers/facturacion_tickets_controller')
        return new Facturacion().subirDocumentoPolicia(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'],
        }),
      ])

    router
      .get('/facturacion/tickets/:id/documentos-policia/:tipo', async (ctx) => {
        const { default: Facturacion } = await import('#controllers/facturacion_tickets_controller')
        return new Facturacion().servirDocumentoPolicia(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'OPERATIVO_TURNOS'],
        }),
      ])

    /* ============================ CERTIFICACIONES ====================== */
    /* ============================= TARIFAS TRÁMITES ==================== */

    router
      .get('/tarifas/tramite', async (ctx) => {
        const { default: TarifasTramitesController } = await import(
          '#controllers/tarifas_tramites_controller'
        )
        return new TarifasTramitesController().byTipoClase(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    /* ================================ TRÁMITES ========================= */

    router
      .get('/tramites/siguiente-numero', async (ctx) => {
        const { default: TramitesController } = await import('#controllers/tramites_controller')
        return new TramitesController().siguienteNumero(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    /* ========================== CHECKLIST DE DOCUMENTOS ================ */

    router
      .get('/tramites/checklist', async (ctx) => {
        const { default: TramiteChecklistsController } = await import(
          '#controllers/tramite_checklists_controller'
        )
        return new TramiteChecklistsController().getByTurno(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .put('/tramites/checklist', async (ctx) => {
        const { default: TramiteChecklistsController } = await import(
          '#controllers/tramite_checklists_controller'
        )
        return new TramiteChecklistsController().upsert(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .get('/tramites/liquidacion-historial', async (ctx) => {
        const { default: LiquidacionPagosController } = await import(
          '#controllers/liquidacion_pagos_controller'
        )
        return new LiquidacionPagosController().getHistorialTurno(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .get('/tramites', async (ctx) => {
        const { default: TramitesController } = await import('#controllers/tramites_controller')
        return new TramitesController().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .get('/tramites/:id', async (ctx) => {
        const { default: TramitesController } = await import('#controllers/tramites_controller')
        return new TramitesController().show(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .post('/tramites', async (ctx) => {
        const { default: TramitesController } = await import('#controllers/tramites_controller')
        return new TramitesController().store(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .put('/tramites/:id', async (ctx) => {
        const { default: TramitesController } = await import('#controllers/tramites_controller')
        return new TramitesController().update(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .post('/tramites/:id/pago', async (ctx) => {
        const { default: TramitesController } = await import('#controllers/tramites_controller')
        return new TramitesController().registrarPago(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .post('/tramites/:turnoNumero/agregar', async (ctx) => {
        const { default: TramitesController } = await import('#controllers/tramites_controller')
        return new TramitesController().agregarATurno(ctx)
      })
      .where('turnoNumero', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    /* ========================== MANDATO ================================ */

    router
      .get('/tramites/:tramiteId/mandato/export-excel', async (ctx) => {
        const { default: FormulariosRuntController } = await import(
          '#controllers/formularios_runt_controller'
        )
        return new FormulariosRuntController().exportMandatoExcel(ctx)
      })
      .where('tramiteId', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    /* ======================== PAQUETE COMPLETO ========================= */

    router
      .get('/tramites/:tramiteId/paquete/export-excel', async (ctx) => {
        const { default: FormulariosRuntController } = await import(
          '#controllers/formularios_runt_controller'
        )
        return new FormulariosRuntController().exportPaqueteCompleto(ctx)
      })
      .where('tramiteId', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    /* ========================== FORMULARIO RUNT ======================== */

    router
      .get('/tramites/:tramiteId/formulario-runt/export-excel', async (ctx) => {
        const { default: FormulariosRuntController } = await import(
          '#controllers/formularios_runt_controller'
        )
        return new FormulariosRuntController().exportExcel(ctx)
      })
      .where('tramiteId', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .get('/tramites/:tramiteId/formulario-runt', async (ctx) => {
        const { default: FormulariosRuntController } = await import(
          '#controllers/formularios_runt_controller'
        )
        return new FormulariosRuntController().show(ctx)
      })
      .where('tramiteId', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .put('/tramites/:tramiteId/formulario-runt', async (ctx) => {
        const { default: FormulariosRuntController } = await import(
          '#controllers/formularios_runt_controller'
        )
        return new FormulariosRuntController().upsert(ctx)
      })
      .where('tramiteId', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    /* ============================ LIQUIDACIÓN ========================== */

    router
      .get('/tramites/:tramiteId/liquidacion', async (ctx) => {
        const { default: TramiteLiquidacionesController } = await import(
          '#controllers/tramite_liquidaciones_controller'
        )
        return new TramiteLiquidacionesController().getByTramite(ctx)
      })
      .where('tramiteId', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .put('/tramites/:tramiteId/liquidacion', async (ctx) => {
        const { default: TramiteLiquidacionesController } = await import(
          '#controllers/tramite_liquidaciones_controller'
        )
        return new TramiteLiquidacionesController().upsert(ctx)
      })
      .where('tramiteId', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .get('/tramites/:tramiteId/liquidacion/export-pdf', async (ctx) => {
        const { default: TramiteLiquidacionesController } = await import(
          '#controllers/tramite_liquidaciones_controller'
        )
        return new TramiteLiquidacionesController().exportLiquidacionPdf(ctx)
      })
      .where('tramiteId', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .post('/tramites/liquidacion/:tramiteLiquidacionId/pago', async (ctx) => {
        const { default: LiquidacionPagosController } = await import(
          '#controllers/liquidacion_pagos_controller'
        )
        return new LiquidacionPagosController().registrarPago(ctx)
      })
      .where('tramiteLiquidacionId', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .get('/tramites/liquidacion-pago/:liquidacionPagoId/pdf', async (ctx) => {
        const { default: LiquidacionPagosController } = await import(
          '#controllers/liquidacion_pagos_controller'
        )
        return new LiquidacionPagosController().getPagoPdf(ctx)
      })
      .where('liquidacionPagoId', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    router
      .get('/tramites/reporte-caja', async (ctx) => {
        const { default: LiquidacionPagosController } = await import(
          '#controllers/liquidacion_pagos_controller'
        )
        return new LiquidacionPagosController().getReporteCaja(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS', 'TRAMITADOR'],
        }),
      ])

    /* ============================ CERTIFICACIONES ====================== */
    /* ============================ CERTIFICACIONES ====================== */

    router
      .post('/certificaciones', async (ctx) => {
        const { default: CertificacionesController } = await import(
          '#controllers/certificaciones_controller'
        )
        return new CertificacionesController().store(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'],
        }),
      ])

    router
      .get('/certificaciones/turno/:turnoId', async (ctx) => {
        const { default: CertificacionesController } = await import(
          '#controllers/certificaciones_controller'
        )
        return new CertificacionesController().showByTurno(ctx)
      })
      .where('turnoId', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'OPERATIVO_TURNOS'],
        }),
      ])

    // Corrección del resultado (Segunda vez, Entrega C2): solo SUPER_ADMIN/GERENCIA.
    router
      .patch('/certificaciones/:turnoId/resultado', async (ctx) => {
        const { default: CertificacionesController } = await import(
          '#controllers/certificaciones_controller'
        )
        return new CertificacionesController().corregirResultado(ctx)
      })
      .where('turnoId', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    /* =============================== OCR (BACKEND) ===================== */

    router
      .post('/ocr/parse-ticket', async (ctx) => {
        const { default: OcrController } = await import('#controllers/ocr_controller')
        return new OcrController().parseTicket(ctx)
      })
      .use(middleware.auth())

    /* ======================== COMPROBANTES DE PAGO ===================== */

    router
      .get('/comprobantes-pago', async (ctx) => {
        const { default: ComprobantesPagoController } = await import(
          '#controllers/comprobantes_pagos_controller'
        )
        return new ComprobantesPagoController().index(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .post('/comprobantes-pago', async (ctx) => {
        const { default: ComprobantesPagoController } = await import(
          '#controllers/comprobantes_pagos_controller'
        )
        return new ComprobantesPagoController().store(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .get('/comprobantes-pago/:id', async (ctx) => {
        const { default: ComprobantesPagoController } = await import(
          '#controllers/comprobantes_pagos_controller'
        )
        return new ComprobantesPagoController().show(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .patch('/comprobantes-pago/:id/evidencia', async (ctx) => {
        const { default: ComprobantesPagoController } = await import(
          '#controllers/comprobantes_pagos_controller'
        )
        return new ComprobantesPagoController().subirEvidencia(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    router
      .delete('/comprobantes-pago/:id/evidencia', async (ctx) => {
        const { default: ComprobantesPagoController } = await import(
          '#controllers/comprobantes_pagos_controller'
        )
        return new ComprobantesPagoController().eliminarEvidencia(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    /* ================================ UPLOADS ========================== */
    // POST y DELETE exigen sesión (cualquier rol, sin restringir todavía —
    // ver hallazgo de seguridad de la revisión QA del Turnero: este endpoint
    // lo comparten Dateos, Comprobantes y Multimedia del Turnero, y no
    // conocemos con certeza todos los flujos que dependen de él, así que el
    // cambio mínimo que cierra "cualquiera sin cuenta puede subir/borrar" es
    // exigir auth sin acotar por rol). GET se deja público a propósito: las
    // pantallas de exhibición (ej. /turnero) referencian estas URLs desde
    // <img>/<video> directo, que no puede mandar el header Authorization.
    router
      .post('/media/upload', async (ctx) => {
        const { default: UploadsController } = await import('#controllers/uploads_controller')
        return new UploadsController().uploadImage(ctx)
      })
      .use(middleware.auth())
    router.get('/uploads/*', async (ctx) => {
      const { default: UploadsController } = await import('#controllers/uploads_controller')
      return new UploadsController().serve(ctx)
    })
    router
      .delete('/uploads/*', async (ctx) => {
        const { default: UploadsController } = await import('#controllers/uploads_controller')
        return new UploadsController().remove(ctx)
      })
      .use(middleware.auth())
    /* ======================== HISTÓRICO RTM =========================== */

    router
      .post('/historico-rtm/preview', async (ctx) => {
        const { default: HistoricoDateoRtmController } = await import(
          '#controllers/historico_dateo_rtm_controller'
        )
        return new HistoricoDateoRtmController().preview(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .post('/historico-rtm/importar', async (ctx) => {
        const { default: HistoricoDateoRtmController } = await import(
          '#controllers/historico_dateo_rtm_controller'
        )
        return new HistoricoDateoRtmController().importar(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    /* ======================== REPORTES ADMINISTRATIVOS ================= */
    router
      .group(() => {
        router.get('/ingresos-canal', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().ingresosPorCanal(ctx)
        })
        router.get('/produccion-lider', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().produccionPorLider(ctx)
        })
        router.get('/asesores', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().reporteAsesores(ctx)
        })
        router.get('/detalle-asesor', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().detallePorAsesor(ctx)
        })
        router.get('/detalle-canal', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().detallePorCanal(ctx)
        })
        router.get('/retencion', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().retencionClientes(ctx)
        })
        router.get('/detalle-retencion', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().detallePorRetencion(ctx)
        })
        router.get('/servicios', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().reporteServicios(ctx)
        })
        router.get('/descuentos-por-tipo', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().descuentosPorTipo(ctx)
        })
        router.get('/descuentos-por-canal', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().descuentosPorCanal(ctx)
        })
        router.get('/descuentos-por-autorizador', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().descuentosPorAutorizador(ctx)
        })
        router.get('/detalle-descuentos', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().detalleDescuentos(ctx)
        })
        router.get('/comisiones', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().reporteComisiones(ctx)
        })
        router.get('/detalle-comisiones', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().detalleComisiones(ctx)
        })
        router.get('/liquidacion-rtm', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().liquidacionRtm(ctx)
        })
        router.get('/liquidacion-rtm/excel', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().liquidacionRtmExcel(ctx)
        })
        router.get('/liquidacion-rtm/detalle-placas', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().liquidacionRtmDetallePlacas(ctx)
        })
        router.get('/liquidacion-rtm/detalle-placas-canal', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().liquidacionRtmDetallePlacasCanal(ctx)
        })
        router.get('/liquidacion-rtm/detalle-placas-descuento', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().liquidacionRtmDetallePlacasDescuento(ctx)
        })
        router.get('/liquidacion-rtm/buscar-placa', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().liquidacionRtmBuscarPlaca(ctx)
        })
        router.post('/liquidacion-rtm/exportar-placas', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().liquidacionRtmExportarPlacas(ctx)
        })
        // Listado PDF de convenios (sección Convenios del modal Liquidación RTM).
        router.post('/liquidacion-rtm/convenios-listado/pdf', async (ctx) => {
          const { default: LiquidacionConvenioListadosController } = await import(
            '#controllers/liquidacion_convenio_listados_controller'
          )
          return new LiquidacionConvenioListadosController().generar(ctx)
        })
        router.get('/liquidacion-rtm/convenios-listado/reimprimir', async (ctx) => {
          const { default: LiquidacionConvenioListadosController } = await import(
            '#controllers/liquidacion_convenio_listados_controller'
          )
          return new LiquidacionConvenioListadosController().reimprimir(ctx)
        })
        router.get('/liquidacion-rtm/convenios-listado/:id/pdf', async (ctx) => {
          const { default: LiquidacionConvenioListadosController } = await import(
            '#controllers/liquidacion_convenio_listados_controller'
          )
          return new LiquidacionConvenioListadosController().pdfPorId(ctx)
        })
        router.get('/historial-liquidaciones/excel', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().historialLiquidacionesExcel(ctx)
        })
        router.get('/historial-liquidaciones', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().historialLiquidaciones(ctx)
        })
        router.get('/historial-liquidaciones/:id', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().historialLiquidacionDetalle(ctx)
        })
        router.get('/trazabilidad-rtm', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().trazabilidadRtm(ctx)
        })
        router.get('/trazabilidad-rtm/excel', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().trazabilidadRtmExcel(ctx)
        })
        router.get('/meta-mensual/config', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaMensualConfigGet(ctx)
        })
        router.post('/meta-mensual/config', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaMensualConfigUpsert(ctx)
        })
        router.get('/meta-mensual/resumen', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaMensualResumen(ctx)
        })
        router.get('/meta-mensual/diario', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaMensualDiario(ctx)
        })
        router.get('/meta-mensual/semanal', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaMensualSemanal(ctx)
        })
        router.get('/meta-mensual/proyectado', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaMensualProyectado(ctx)
        })
        router.get('/meta-mensual/rango', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaMensualRango(ctx)
        })
        router.get('/super-informe/meta-mensual', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaMensualSuperInforme(ctx)
        })
        router.get('/meta-comercial/config', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaComercialConfigGet(ctx)
        })
        router.post('/meta-comercial/config', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaComercialConfigUpsert(ctx)
        })
        router.get('/meta-comercial/resumen', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaComercialResumen(ctx)
        })
        router.get('/meta-comercial/diario', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaComercialDiario(ctx)
        })
        router.get('/meta-comercial/semanal', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaComercialSemanal(ctx)
        })
        router.get('/meta-comercial/proyectado', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaComercialProyectado(ctx)
        })
        router.get('/meta-comercial/detalle-vehiculo', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaComercialDetalleVehiculo(ctx)
        })
        router.get('/meta-comercial/ingreso-real-dateo', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaComercialIngresoRealDateo(ctx)
        })
        router.get('/super-informe/meta-comercial', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().metaComercialSuperInforme(ctx)
        })
        router.get('/super-informe/pdf', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().superInformePdf(ctx)
        })
        router.get('/super-informe/resumen-contable', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().superInformeResumenContable(ctx)
        })
        router.get('/super-informe/telemercadeo', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().superInformeTelemercadeo(ctx)
        })
        router.get('/super-informe/reconciliacion-rtm', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().superInformeReconciliacionRtm(ctx)
        })
        router.get('/discrepancias-rtm', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().discrepanciasRtmHistorial(ctx)
        })
        // Segunda vez (Entrega C2): solo conteos.
        router.get('/segunda-vez', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().segundaVez(ctx)
        })
        router.get('/segunda-vez/excel', async (ctx) => {
          const { default: ReportesAdministrativosController } = await import(
            '#controllers/reportes_administrativos_controller'
          )
          return new ReportesAdministrativosController().segundaVezExcel(ctx)
        })
      })
      .prefix('/reportes-admin')
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD'] }),
      ])

    // Roles ampliados respecto al resto de /reportes-admin: OPERATIVO_TURNOS
    // necesita descargar el Excel del informe que se genera justo al importar
    // RepGeneral (misma pantalla /rtm/estado-turnos), no solo desde el
    // historial que ven SUPER_ADMIN/GERENCIA/CONTABILIDAD.
    router
      .get('/reportes-admin/discrepancias-rtm/:id/excel', async (ctx) => {
        const { default: ReportesAdministrativosController } = await import(
          '#controllers/reportes_administrativos_controller'
        )
        return new ReportesAdministrativosController().discrepanciasRtmExcel(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({
          roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'OPERATIVO_TURNOS'],
        }),
      ])

    /* ======================== TARIFAS POR SERVICIO ====================== */
    router
      .group(() => {
        router.get('/', async (ctx) => {
          const { default: TarifasServiciosController } = await import(
            '#controllers/tarifas_servicios_controller'
          )
          return new TarifasServiciosController().index(ctx)
        })
        router.post('/', async (ctx) => {
          const { default: TarifasServiciosController } = await import(
            '#controllers/tarifas_servicios_controller'
          )
          return new TarifasServiciosController().store(ctx)
        })
        router.put('/:id', async (ctx) => {
          const { default: TarifasServiciosController } = await import(
            '#controllers/tarifas_servicios_controller'
          )
          return new TarifasServiciosController().update(ctx)
        })
        router.delete('/:id', async (ctx) => {
          const { default: TarifasServiciosController } = await import(
            '#controllers/tarifas_servicios_controller'
          )
          return new TarifasServiciosController().destroy(ctx)
        })
      })
      .prefix('/tarifas-servicios')
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    /* ============================================================
     *          TICKETS INTERNOS (genérico + Excepción de Dateo)
     * ============================================================*/

    // Catálogo de tipos de ticket que el usuario autenticado puede CREAR —
    // filtrado server-side por roles_creador (mismo criterio que
    // roles_controller.ts para otros selectores). Sin checkRole: el
    // filtrado es interno, según el rol de quien pregunta.
    router
      .get('/tipos-ticket', async (ctx) => {
        const { default: TicketsController } = await import('#controllers/tickets_controller')
        return new TicketsController().tiposIndex(ctx)
      })
      .use([middleware.auth()])

    // Bandeja general — abierta a cualquier rol autenticado, el propio
    // controller filtra por roles_resuelve/creado_por_id (ver
    // tickets_controller.ts::index()).
    router
      .get('/tickets', async (ctx) => {
        const { default: TicketsController } = await import('#controllers/tickets_controller')
        return new TicketsController().index(ctx)
      })
      .use([middleware.auth()])

    // Estadísticas, exportación y contador de pendientes: solo gerencia.
    router
      .get('/tickets/estadisticas', async (ctx) => {
        const { default: TicketsController } = await import('#controllers/tickets_controller')
        return new TicketsController().estadisticas(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .get('/tickets/exportar', async (ctx) => {
        const { default: TicketsController } = await import('#controllers/tickets_controller')
        return new TicketsController().exportar(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .get('/tickets/pendientes/contador', async (ctx) => {
        const { default: TicketsController } = await import('#controllers/tickets_controller')
        return new TicketsController().contadorPendientes(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .get('/tickets/:id', async (ctx) => {
        const { default: TicketsController } = await import('#controllers/tickets_controller')
        return new TicketsController().show(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth()])

    router
      .post('/tickets/comentarios', async (ctx) => {
        const { default: TicketsController } = await import('#controllers/tickets_controller')
        return new TicketsController().agregarComentario(ctx)
      })
      .use([middleware.auth()])

    // 🆕 Configuración de ventana de ticket con comisión completa (global +
    // override por asesor) — mismo patrón que
    // /captacion-dateos/config/max-redateos.
    router
      .get('/tickets/config/ventana', async (ctx) => {
        const { default: TicketsExcepcionDateoController } = await import(
          '#controllers/tickets_excepcion_dateo_controller'
        )
        return new TicketsExcepcionDateoController().ventanaConfigGet(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .post('/tickets/config/ventana', async (ctx) => {
        const { default: TicketsExcepcionDateoController } = await import(
          '#controllers/tickets_excepcion_dateo_controller'
        )
        return new TicketsExcepcionDateoController().ventanaConfigUpsert(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .get('/tickets/config/ventana/asesores', async (ctx) => {
        const { default: TicketsExcepcionDateoController } = await import(
          '#controllers/tickets_excepcion_dateo_controller'
        )
        return new TicketsExcepcionDateoController().ventanaAsesoresIndex(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA', 'CONTABILIDAD', 'COMERCIAL'] }),
      ])

    router
      .post('/tickets/config/ventana/asesores', async (ctx) => {
        const { default: TicketsExcepcionDateoController } = await import(
          '#controllers/tickets_excepcion_dateo_controller'
        )
        return new TicketsExcepcionDateoController().ventanaAsesoresUpsert(ctx)
      })
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .delete('/tickets/config/ventana/asesores/:id', async (ctx) => {
        const { default: TicketsExcepcionDateoController } = await import(
          '#controllers/tickets_excepcion_dateo_controller'
        )
        return new TicketsExcepcionDateoController().ventanaAsesoresDelete(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    // Excepción de Dateo — roles_creador/roles_resuelve del seed
    // (database/migrations/1787000000006_insert_tipo_ticket_excepcion_dateo.ts).
    router
      .post('/tickets-excepcion-dateo', async (ctx) => {
        const { default: TicketsExcepcionDateoController } = await import(
          '#controllers/tickets_excepcion_dateo_controller'
        )
        return new TicketsExcepcionDateoController().crear(ctx)
      })
      .use([
        middleware.auth(),
        middleware.checkRole({ roles: ['COMERCIAL', 'SUPER_ADMIN', 'GERENCIA'] }),
      ])

    router
      .patch('/tickets-excepcion-dateo/:id/aprobar', async (ctx) => {
        const { default: TicketsExcepcionDateoController } = await import(
          '#controllers/tickets_excepcion_dateo_controller'
        )
        return new TicketsExcepcionDateoController().aprobar(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    router
      .patch('/tickets-excepcion-dateo/:id/rechazar', async (ctx) => {
        const { default: TicketsExcepcionDateoController } = await import(
          '#controllers/tickets_excepcion_dateo_controller'
        )
        return new TicketsExcepcionDateoController().rechazar(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    // Corrección del convenio de un ticket YA APROBADO (solo comisión PENDIENTE).
    router
      .patch('/tickets-excepcion-dateo/:id/convenio', async (ctx) => {
        const { default: TicketsExcepcionDateoController } = await import(
          '#controllers/tickets_excepcion_dateo_controller'
        )
        return new TicketsExcepcionDateoController().corregirConvenio(ctx)
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    // Vista previa de la corrección (mismo cálculo, sin guardar).
    router
      .post('/tickets-excepcion-dateo/:id/convenio/simular', async (ctx) => {
        const { default: TicketsExcepcionDateoController } = await import(
          '#controllers/tickets_excepcion_dateo_controller'
        )
        return new TicketsExcepcionDateoController().corregirConvenio(ctx, { simular: true })
      })
      .where('id', /^[0-9]+$/)
      .use([middleware.auth(), middleware.checkRole({ roles: ['SUPER_ADMIN', 'GERENCIA'] })])

    /* ============== FIN TICKETS INTERNOS ============== */
  })
  .prefix('/api')
