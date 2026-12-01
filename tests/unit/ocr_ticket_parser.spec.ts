import { test } from '@japa/runner'
import app from '@adonisjs/core/services/app'
import fs from 'node:fs/promises'
import {
  extractActivAutos,
  extraerPrefijoConsecutivo,
  esPlantillaActivAutos,
  pickTime,
  to24h,
  validarTotales,
} from '#services/ocr_ticket_parser'

/**
 * Texto de dos tickets reales de caja (Bogotá) con placa, NIT, vendedor y PIN
 * ficticios. POS1 fallaba (prefijo/consecutivo en blanco); FE ya funcionaba.
 */
const leer = (f: string) => fs.readFile(app.makePath('tests/fixtures', f), 'utf8')

/** Ticket POS1 con líneas cambiadas, para simular lecturas del OCR. */
async function pos1Con(...cambios: [string, string][]) {
  let txt = await leer('ocr_ticket_pos1.txt')
  for (const [de, a] of cambios) txt = txt.replace(de, a)
  return txt
}

test.group('OCR ticket | plantilla Activautos', () => {
  test('ticket FV POS1 - 10525: prefijo con número, fecha, hora AM y totales', async ({
    assert,
  }) => {
    const txt = await leer('ocr_ticket_pos1.txt')
    assert.isTrue(esPlantillaActivAutos(txt))
    const c = extractActivAutos(txt)

    assert.equal(c.prefijo, 'POS1')
    assert.equal(c.consecutivo, '10525')
    assert.equal(c.fecha, '2026-12-01')
    assert.equal(c.hora, '08:54:59')
    assert.equal(c.fechaHora, '2026-12-01T08:54:59')
    assert.equal(c.placa, 'ABC123')
    assert.equal(c.pin, '1796130000000000001')
    assert.equal(c.vendedor, 'VENDEDOR PRUEBA UNO')
    assert.equal(c.marca, 'CHEVROLET OPTRA')
    assert.equal(c.subtotal, 294380)
    assert.equal(c.iva, 44316)
    assert.equal(c.retenciones, 0)
    assert.equal(c.totalFactura, 338696)
    assert.equal(c.totalPago, 338696)
    assert.isTrue(validarTotales(c).cuadra)
  })

  test('ticket FV FE - 12174 sigue leyéndose igual (prefijo FE)', async ({ assert }) => {
    const c = extractActivAutos(await leer('ocr_ticket_fe.txt'))

    assert.equal(c.prefijo, 'FE')
    assert.equal(c.consecutivo, '12174')
    assert.equal(c.fechaHora, '2026-12-01T08:56:11')
    assert.equal(c.placa, 'ABC124')
    assert.equal(c.nit, '222.222.222.222')
    assert.equal(c.pin, '17961300000000000002 T10')
    assert.equal(c.vendedor, 'VENDEDOR PRUEBA DOS')
    assert.equal(c.marca, 'KIA NEW SPORTAGE LX')
    assert.equal(c.subtotal, 294820)
    assert.equal(c.iva, 44400)
    assert.equal(c.totalFactura, 339220)
    assert.equal(c.totalPago, 339220)
    assert.isTrue(validarTotales(c).cuadra)
  })

  test('IVA de la cabecera ("IVA REGIMEN COMUN") y RTE IVA no se toman como IVA', async ({
    assert,
  }) => {
    const txt = await pos1Con([
      'RTE IVA                                 0',
      'RTE IVA                             1.000',
    ])
    const c = extractActivAutos(txt)
    assert.equal(c.iva, 44316)
    assert.equal(c.retenciones, 1000)
  })

  test('FECHA y HORA partidas en dos líneas', async ({ assert }) => {
    const txt = await pos1Con([
      'FECHA 01/12/2026         HORA  08:54:59 AM',
      'FECHA 01/12/2026\nHORA  08:54:59 AM',
    ])
    assert.equal(extractActivAutos(txt).fechaHora, '2026-12-01T08:54:59')
  })

  test('fecha con O/l en vez de 0/1 y hora PM', async ({ assert }) => {
    const txt = await pos1Con([
      'FECHA 01/12/2026         HORA  08:54:59 AM',
      'FECHA 0l/12/2O26         HORA  02:15:00 PM',
    ])
    assert.equal(extractActivAutos(txt).fechaHora, '2026-12-01T14:15:00')
  })

  test('sin hora: devuelve la fecha y no inventa 00:00:00', async ({ assert }) => {
    const txt = await pos1Con(['HORA  08:54:59 AM', ''])
    const c = extractActivAutos(txt)
    assert.equal(c.fecha, '2026-12-01')
    assert.isNull(c.hora)
    assert.isNull(c.fechaHora)
  })

  // Texto crudo de Tesseract sobre la foto real del ticket POS1 (371 px de
  // ancho, sin agrandar): lee casi todos los 0 como 8. Placa/vendedor/PIN
  // reemplazados por ficticios. La causa se corrigió en el preproceso
  // (ocr_controller agranda a 2200 px); esto cubre lo que el parser rescata
  // si vuelve a llegar texto así.
  test('texto crudo de foto pequeña (0 leído como 8): rescata fecha y hora, propone totales', async ({
    assert,
  }) => {
    const c = extractActivAutos(await leer('ocr_ticket_pos1_crudo_baja_resolucion.txt'))

    assert.equal(c.fechaHora, '2026-12-01T08:54:59') // "81/12/2626" y "88:54:59 AM"
    assert.equal(c.prefijo, 'POS1')
    // El consecutivo no tiene con qué validarse: queda como lo leyó el OCR.
    assert.equal(c.consecutivo, '18525')
    assert.equal(c.retenciones, 0) // "RTE IVA [" / "e" no son montos
    assert.equal(c.totalPago, 338696)

    const v = validarTotales(c)
    assert.isFalse(v.cuadra)
    assert.deepEqual(v.sugerencia?.cambios, [
      { campo: 'subtotal', leido: 294388, propuesto: 294380 },
      { campo: 'iva', leido: 244316, propuesto: 44316 },
    ])
  })
})

test.group('OCR ticket | 0 leído como 8 en fecha y hora', () => {
  const casos: [string, string][] = [
    ['FECHA 81/12/2026 HORA 08:54:59 AM', '2026-12-01T08:54:59'],
    ['FECHA 01/12/2626 HORA 88:54:59 AM', '2026-12-01T08:54:59'],
    ['FECHA 01/12/2026 HORA 08:58:89 PM', '2026-12-01T20:58:09'],
    // Válidos tal cual: no se tocan
    ['FECHA 28/12/2026 HORA 08:18:28 PM', '2026-12-28T20:18:28'],
  ]
  for (const [linea, esperado] of casos) {
    test(`"${linea}" → ${esperado}`, async ({ assert }) => {
      const txt = await pos1Con(['FECHA 01/12/2026         HORA  08:54:59 AM', linea])
      assert.equal(extractActivAutos(txt).fechaHora, esperado)
    })
  }
})

test.group('OCR ticket | prefijo y consecutivo', () => {
  const casos: [string, string | null, string | null][] = [
    ['TIQUETE POS No           FV POS1 - 10525', 'POS1', '10525'],
    ['TIQUETE POS No              FV FE - 12174', 'FE', '12174'],
    ['TIQUETE POS No FV POS 1 - 10525', 'POS1', '10525'],
    ['TIQUETE POS No FV P0S1-10525', 'POS1', '10525'],
    ['TIQUETE POS No FV FE 12174', 'FE', '12174'],
    ['TIQUETE POS No FV FE: 1960', 'FE', '1960'],
    ['TIQUETE POS No FVPOS1 - 10525', 'POS1', '10525'],
    // El OCR perdió "FV"
    ['TIQUETE POS No   POS1 - 10525', 'POS1', '10525'],
    // Solo la etiqueta: no toma "POS No" como prefijo
    ['TIQUETE POS No', null, null],
    ['TEL 2829818 - 3125876500', null, null],
  ]
  for (const [linea, prefijo, consecutivo] of casos) {
    test(`"${linea}"`, ({ assert }) => {
      assert.deepEqual(extraerPrefijoConsecutivo(linea), { prefijo, consecutivo })
    })
  }
})

test.group('OCR ticket | hora AM/PM', () => {
  const casos: [string, string][] = [
    ['HORA  08:54:59 AM', '08:54:59'],
    ['HORA 08:54:59AM', '08:54:59'],
    ['HORA 08 : 54 : 59 a. m.', '08:54:59'],
    ['HORA 08.54.59 PM', '20:54:59'],
    ['HORA 12:05:00 AM', '00:05:00'],
    ['HORA 12:05:00 PM', '12:05:00'],
    ['HORA 17:03', '17:03:00'],
  ]
  for (const [linea, esperado] of casos) {
    test(`"${linea}" → ${esperado}`, ({ assert }) => {
      assert.equal(to24h(pickTime(linea) || ''), esperado)
    })
  }

  test('en todo el texto exige segundos (no toma montos)', ({ assert }) => {
    assert.isNull(pickTime('SUBTOTAL 294.380 IVA 44.316', true))
  })
})

test.group('OCR ticket | coherencia subtotal + IVA = total', () => {
  test('caso real POS1: subtotal 294.388 e IVA 244.316 mal leídos → propone 294.380 y 44.316', async ({
    assert,
  }) => {
    const txt = await pos1Con(
      ['SUBTOTAL                          294.380', 'SUBTOTAL                          294.388'],
      ['IVA                                44.316', 'IVA                               244.316']
    )
    const c = extractActivAutos(txt)
    assert.equal(c.subtotal, 294388)
    assert.equal(c.iva, 244316)

    const v = validarTotales(c)
    assert.isFalse(v.cuadra)
    assert.equal(v.diferencia, 294388 + 244316 - 338696)
    assert.deepEqual(v.camposRevisar, ['subtotal', 'iva'])
    assert.deepEqual(v.sugerencia, {
      subtotal: 294380,
      iva: 44316,
      totalFactura: 338696,
      cambios: [
        { campo: 'subtotal', leido: 294388, propuesto: 294380 },
        { campo: 'iva', leido: 244316, propuesto: 44316 },
      ],
    })
    assert.isString(v.mensaje)
  })

  test('solo el subtotal mal leído (un dígito)', ({ assert }) => {
    const v = validarTotales({ subtotal: 294388, iva: 44316, totalFactura: 338696 })
    assert.isFalse(v.cuadra)
    assert.deepEqual(v.sugerencia?.cambios, [
      { campo: 'subtotal', leido: 294388, propuesto: 294380 },
    ])
  })

  test('solo el IVA con un dígito de más', ({ assert }) => {
    const v = validarTotales({ subtotal: 294380, iva: 244316, totalFactura: 338696 })
    assert.deepEqual(v.sugerencia?.cambios, [{ campo: 'iva', leido: 244316, propuesto: 44316 }])
  })

  test('el total confirmado por el pago no se propone cambiar', ({ assert }) => {
    const v = validarTotales({
      subtotal: 294388,
      iva: 44316,
      totalFactura: 338696,
      totalPago: 338696,
    })
    assert.notInclude(v.camposRevisar, 'totalFactura')
    assert.equal(v.sugerencia?.totalFactura, 338696)
  })

  test('sin corrección simple: marca los tres campos y no propone nada', ({ assert }) => {
    const v = validarTotales({ subtotal: 250000, iva: 44316, totalFactura: 338696 })
    assert.isFalse(v.cuadra)
    assert.isNull(v.sugerencia)
    assert.deepEqual(v.camposRevisar, ['subtotal', 'iva', 'totalFactura'])
  })

  test('diferencia de redondeo dentro de la tolerancia cuadra', ({ assert }) => {
    assert.isTrue(validarTotales({ subtotal: 294381, iva: 44316, totalFactura: 338696 }).cuadra)
  })

  test('las retenciones se restan del total', ({ assert }) => {
    const v = validarTotales({
      subtotal: 294380,
      iva: 44316,
      retenciones: 1000,
      totalFactura: 337696,
    })
    assert.isTrue(v.cuadra)
  })

  test('sin subtotal o sin total no se valida', ({ assert }) => {
    assert.isNull(validarTotales({ subtotal: 0, iva: 44316, totalFactura: 338696 }).cuadra)
    assert.isNull(validarTotales({ subtotal: 294380, iva: 44316, totalFactura: 0 }).cuadra)
  })
})
