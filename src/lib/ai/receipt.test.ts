import { describe, it, expect, vi, afterEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  buildExtraction,
  describeDisputedReadings,
  extractReceiptFromFiles,
  formatDisputedReceiptNote,
  parseReceiptJson,
  readReceiptConsensus,
  isPlausibleAverage,
  formatHeldQuoteNote,
  formatReceiptNote,
  formatStalledQuoteNote,
  inferPropertyType,
  saveReceiptData,
  CONSUMO_FIELD_NAME,
  type ReceiptExtraction,
} from './receipt'
import { CIUDAD_FIELD_NAME, PROPIEDAD_FIELD_NAME } from '@/lib/contacts/lead-form'
import type { SolarTier } from '@/lib/quotes/pricing'

/**
 * Minimal in-memory fake covering exactly the two tables + chains
 * upsertField uses: find-or-create on custom_fields, then a
 * conditional read + upsert on contact_custom_values.
 */
function fakeDb(seed: {
  fields?: { id: string; account_id: string; field_name: string }[]
  values?: { contact_id: string; custom_field_id: string; value: string }[]
} = {}) {
  const fields: Record<string, unknown>[] = [...(seed.fields ?? [])]
  const values: Record<string, unknown>[] = [...(seed.values ?? [])]
  let nextId = 0

  function table(rows: Record<string, unknown>[], onInsert?: (p: Record<string, unknown>) => Record<string, unknown>) {
    let filters: [string, unknown][] = []
    const chain = {
      select: () => chain,
      eq: (k: string, v: unknown) => {
        filters = [...filters, [k, v]]
        return chain
      },
      maybeSingle: () => {
        const match = rows.find((r) => filters.every(([k, v]) => r[k] === v))
        filters = []
        return Promise.resolve({ data: match ?? null, error: null })
      },
      insert: (payload: Record<string, unknown>) => {
        const created = onInsert!(payload)
        return {
          select: () => ({
            single: () => Promise.resolve({ data: created, error: null }),
          }),
        }
      },
      upsert: (payload: Record<string, unknown>) => {
        const idx = rows.findIndex(
          (r) =>
            r.contact_id === payload.contact_id &&
            r.custom_field_id === payload.custom_field_id,
        )
        if (idx >= 0) rows[idx] = { ...rows[idx], ...payload }
        else rows.push(payload)
        return Promise.resolve({ error: null })
      },
    }
    return chain
  }

  const db = {
    from: (name: string) =>
      name === 'custom_fields'
        ? table(fields, (payload) => {
            const created = { id: `field-${++nextId}`, ...payload }
            fields.push(created)
            return created
          })
        : table(values),
  } as unknown as SupabaseClient

  return { db, fields, values }
}

function extraction(overrides: Partial<ReceiptExtraction> = {}): ReceiptExtraction {
  const base: ReceiptExtraction = {
    consumo_periodo_actual_kwh: null,
    periodo_actual: null,
    historial_bimestres_kwh: [],
    historial_bimestres_periodo: [],
    cantidad_periodos_usados: 0,
    promedio_bimestral_kwh: null,
    incluye_periodo_actual: false,
    periodos_promediados_kwh: [],
    tarifa: null,
    numero_servicio: null,
    ciudad: null,
    importe_periodo_mxn: null,
    importe_dap_mxn: null,
    importe_total_a_pagar_mxn: null,
    historial_bimestres_importe_mxn: [],
    costo_periodo_mxn: null,
    advertencias: '',
    ...overrides,
  }
  // Derived unless a test states them outright, so a fixture cannot
  // claim a current period in one field and deny it in another — the
  // review gate keys off exactly that disagreement.
  return {
    ...base,
    incluye_periodo_actual:
      overrides.incluye_periodo_actual ??
      base.consumo_periodo_actual_kwh != null,
    periodos_promediados_kwh:
      overrides.periodos_promediados_kwh ??
      [
        base.consumo_periodo_actual_kwh,
        ...base.historial_bimestres_kwh,
      ].filter((v): v is number => v != null),
  }
}

describe('parseReceiptJson', () => {
  it('parses a clean extraction and computes the average itself', () => {
    const raw = JSON.stringify({
      consumo_periodo_actual_kwh: 1450,
      periodo_actual: '01 May 26 - 30 Jun 26',
      historial_bimestres_kwh: [1380, 1420, 1500, 1290, 1410],
      tarifa: '1',
      ciudad: 'Cancún',
      advertencias: '',
    })
    const r = parseReceiptJson(raw)
    expect(r).not.toBeNull()
    // (1450+1380+1420+1500+1290+1410) / 6 = 1408.33… → 1408. Computed
    // here, never trusted from a (now removed) model-reported field.
    expect(r!.promedio_bimestral_kwh).toBe(1408)
    expect(r!.cantidad_periodos_usados).toBe(6)
    expect(r!.historial_bimestres_kwh).toHaveLength(5)
    expect(r!.tarifa).toBe('1')
    expect(r!.ciudad).toBe('Cancún')
  })

  it('caps the historial at 5 bimestres even if the model returns more — never more than a year', () => {
    const raw = JSON.stringify({
      consumo_periodo_actual_kwh: 1000,
      // 7 values — a receipt whose chart shows more than 5 bars, or a
      // model that didn't follow the "only the 5 most recent" rule.
      historial_bimestres_kwh: [900, 950, 1000, 1050, 1100, 1150, 1200],
    })
    const r = parseReceiptJson(raw)!
    expect(r.historial_bimestres_kwh).toEqual([900, 950, 1000, 1050, 1100])
    expect(r.cantidad_periodos_usados).toBe(6) // actual + 5, hard ceiling
  })

  it('averages over whatever is legible when a period is missing', () => {
    const r = parseReceiptJson(
      '{"consumo_periodo_actual_kwh": null, "historial_bimestres_kwh": [1000, 1200, 1400]}',
    )!
    expect(r.promedio_bimestral_kwh).toBe(1200) // (1000+1200+1400)/3
    expect(r.cantidad_periodos_usados).toBe(3)
  })

  it('returns a null average when nothing legible was extracted', () => {
    const r = parseReceiptJson(
      '{"consumo_periodo_actual_kwh": null, "historial_bimestres_kwh": []}',
    )!
    expect(r.promedio_bimestral_kwh).toBeNull()
    expect(r.cantidad_periodos_usados).toBe(0)
  })

  it('tolerates code fences and prose around the JSON', () => {
    const raw =
      'Aquí está:\n```json\n{"historial_bimestres_kwh": [], "consumo_periodo_actual_kwh": 1200, "periodo_actual": null, "tarifa": null, "ciudad": null, "advertencias": "solo una página"}\n```'
    const r = parseReceiptJson(raw)
    expect(r).not.toBeNull()
    expect(r!.promedio_bimestral_kwh).toBe(1200)
    expect(r!.advertencias).toBe('solo una página')
  })

  it('rounds a fractional average (banker beware: .5 rounds up)', () => {
    const r = parseReceiptJson(
      '{"consumo_periodo_actual_kwh": 10, "historial_bimestres_kwh": [11]}',
    )
    expect(r!.promedio_bimestral_kwh).toBe(11) // (10+11)/2 = 10.5 → 11
  })

  it('records whether the current period made it into the average', () => {
    const conActual = parseReceiptJson(
      '{"consumo_periodo_actual_kwh": 2545, "historial_bimestres_kwh": [1126, 879]}',
    )!
    expect(conActual.incluye_periodo_actual).toBe(true)
    expect(conActual.periodos_promediados_kwh).toEqual([2545, 1126, 879])

    // Page 1 unreadable. The average still computes off history — the
    // flag is the only thing standing between that and a priced PDF.
    const sinActual = parseReceiptJson(
      '{"historial_bimestres_kwh": [1126, 879]}',
    )!
    expect(sinActual.incluye_periodo_actual).toBe(false)
    expect(sinActual.periodos_promediados_kwh).toEqual([1126, 879])
    expect(sinActual.advertencias).toContain('periodo actual')
  })

  it('averages exactly the six periods it reports', () => {
    // Fabiola's bill. The arithmetic here is the whole quote: 7,318 / 6
    // = 1,220 kWh, which is the 8-panel tier.
    const r = parseReceiptJson(
      '{"consumo_periodo_actual_kwh": 2545, "historial_bimestres_kwh": [1126, 879, 1067, 1485, 216]}',
    )!
    expect(r.periodos_promediados_kwh).toHaveLength(6)
    expect(r.cantidad_periodos_usados).toBe(6)
    expect(r.promedio_bimestral_kwh).toBe(1220)
  })

  it('ignores a model-reported average entirely — always recomputes', () => {
    // Even if the model still emits these (legacy fields), they must
    // never leak through: the average is only ever derived from
    // consumo_periodo_actual_kwh + historial_bimestres_kwh.
    const r = parseReceiptJson(
      '{"consumo_periodo_actual_kwh": 1000, "historial_bimestres_kwh": [1000], "promedio_bimestral_kwh": 99999, "cantidad_periodos_usados": 42}',
    )!
    expect(r.promedio_bimestral_kwh).toBe(1000)
    expect(r.cantidad_periodos_usados).toBe(2)
  })

  it('filters non-numeric garbage out of historial instead of trusting it', () => {
    const r = parseReceiptJson(
      '{"historial_bimestres_kwh": [1380, "x", 1500], "advertencias": 42, "ciudad": 123}',
    )
    expect(r).not.toBeNull()
    expect(r!.historial_bimestres_kwh).toEqual([1380, 1500])
    expect(r!.promedio_bimestral_kwh).toBe(1440) // (1380+1500)/2
    // `advertencias: 42` is not a string and must not leak through. The
    // text that IS here is the one parseReceiptJson raises on its own:
    // this payload carries no current period.
    expect(r!.advertencias).not.toContain('42')
    expect(r!.advertencias).toContain('periodo actual')
    expect(r!.ciudad).toBeNull()
  })

  it('trims ciudad and nulls out a blank string', () => {
    expect(parseReceiptJson('{"ciudad": "  Cancún  "}')!.ciudad).toBe('Cancún')
    expect(parseReceiptJson('{"ciudad": "   "}')!.ciudad).toBeNull()
  })

  it('returns null for non-JSON output', () => {
    expect(parseReceiptJson('No pude leer la imagen, disculpa.')).toBeNull()
    expect(parseReceiptJson('')).toBeNull()
  })

  it('matches the hand-computed average on a real CFE bill', () => {
    // Regression guard, from a live misread: the model reported the
    // page-1 METER READING (lectura actual 1922) instead of the
    // period consumption (total del periodo 728), which inflated the
    // average to 1411 and produced a wrong quote. With the correct
    // page-1 figure the six periods must average 1212.
    const r = parseReceiptJson(
      JSON.stringify({
        consumo_periodo_actual_kwh: 728,
        periodo_actual: '12 ENE 26 - 10 MAR 26',
        historial_bimestres_kwh: [946, 1202, 1270, 1701, 1422],
        tarifa: '1',
        ciudad: 'Cancún',
        advertencias: '',
      }),
    )!
    expect(r.cantidad_periodos_usados).toBe(6) // 1 actual + 5 previos
    expect(r.promedio_bimestral_kwh).toBe(1212)

    // And the shape of the bug itself: a meter reading in that slot
    // lands on the wrong number the customer actually saw.
    const misread = parseReceiptJson(
      JSON.stringify({
        consumo_periodo_actual_kwh: 1922,
        historial_bimestres_kwh: [946, 1202, 1270, 1701, 1422],
      }),
    )!
    expect(misread.promedio_bimestral_kwh).toBe(1411)
  })

  it('picks the recent year out of a twelve-row historial', () => {
    // Moisés Gómez's bill, the second live misread. Page 2 prints ELEVEN
    // prior bimesters and the model used to be asked to pick "the 5 most
    // recent" out of them on its own. The quote went out at 1,090 kWh —
    // 8 paneles, $75,500 — when the current bimester plus the five rows
    // that actually precede it average 864, which is 6 paneles and
    // $62,400. Now the dates decide, so the extra rows are inert.
    const r = parseReceiptJson(
      JSON.stringify({
        consumo_periodo_actual_kwh: 1574,
        periodo_actual: '12 JUN 26 - 13 AGO 26',
        historial_bimestres_kwh: [
          1076, 446, 459, 643, 984, 1043, 1241, 1157, 860, 1397, 1450,
        ],
        historial_periodos: [
          'del 10 ABR 26 al 12 JUN 26',
          'del 10 FEB 26 al 10 ABR 26',
          'del 11 DIC 25 al 10 FEB 26',
          'del 10 OCT 25 al 11 DIC 25',
          'del 12 AGO 25 al 10 OCT 25',
          'del 11 JUN 25 al 12 AGO 25',
          'del 09 ABR 25 al 11 JUN 25',
          'del 07 FEB 25 al 09 ABR 25',
          'del 11 DIC 24 al 07 FEB 25',
          'del 10 OCT 24 al 11 DIC 24',
          'del 12 AGO 24 al 10 OCT 24',
        ],
        tarifa: '1D',
        ciudad: 'CANCUN,Q.R.',
        advertencias: '',
      }),
    )!
    expect(r.historial_bimestres_kwh).toEqual([1076, 446, 459, 643, 984])
    expect(r.cantidad_periodos_usados).toBe(6)
    expect(r.promedio_bimestral_kwh).toBe(864)
    expect(r.promedio_bimestral_kwh).not.toBe(1090)
  })

  it('still reads a historial the model reports out of order', () => {
    // The failure mode the dates exist to absorb. Same eleven rows,
    // shuffled: the answer must not move.
    const r = parseReceiptJson(
      JSON.stringify({
        consumo_periodo_actual_kwh: 1574,
        periodo_actual: '12 JUN 26 - 13 AGO 26',
        historial_bimestres_kwh: [1450, 860, 984, 1076, 1241, 459, 446, 643],
        historial_periodos: [
          'del 12 AGO 24 al 10 OCT 24',
          'del 11 DIC 24 al 07 FEB 25',
          'del 12 AGO 25 al 10 OCT 25',
          'del 10 ABR 26 al 12 JUN 26',
          'del 09 ABR 25 al 11 JUN 25',
          'del 11 DIC 25 al 10 FEB 26',
          'del 10 FEB 26 al 10 ABR 26',
          'del 10 OCT 25 al 11 DIC 25',
        ],
      }),
    )!
    expect(r.historial_bimestres_kwh).toEqual([1076, 446, 459, 643, 984])
    expect(r.promedio_bimestral_kwh).toBe(864)
  })

  it('falls back to the reported order when the dates are missing', () => {
    // Every reading taken before this field existed, and every one typed
    // by hand in the Cotizador. Must behave exactly as it always did.
    const r = parseReceiptJson(
      JSON.stringify({
        consumo_periodo_actual_kwh: 728,
        historial_bimestres_kwh: [946, 1202, 1270, 1701, 1422, 999, 888],
      }),
    )!
    expect(r.historial_bimestres_kwh).toEqual([946, 1202, 1270, 1701, 1422])
    expect(r.promedio_bimestral_kwh).toBe(1212)
  })
})

describe('parseReceiptJson — importes en pesos', () => {
  /** Osvaldo Coyac's real receipt, transcribed from the photos. */
  const OSVALDO = {
    consumo_periodo_actual_kwh: 2944,
    periodo_actual: '22 MAY 26 - 22 JUL 26',
    historial_bimestres_kwh: [2177, 1487, 1447, 1966, 2788],
    tarifa: '1D',
    ciudad: 'CANCUN, Q.R.',
    importe_periodo_mxn: 9814.27,
    importe_dap_mxn: 423.03,
    importe_total_a_pagar_mxn: 10237.85,
    historial_bimestres_importe_mxn: [6481, 5815, 5589, 7999, 9173],
    advertencias: '',
  }

  it('derives the period cost as charge + DAP, not the total to pay', () => {
    const r = parseReceiptJson(JSON.stringify(OSVALDO))!
    expect(r.costo_periodo_mxn).toBeCloseTo(10237.3, 2)
    expect(r.costo_periodo_mxn).not.toBe(r.importe_total_a_pagar_mxn)
    expect(r.promedio_bimestral_kwh).toBe(2135)
    expect(r.cantidad_periodos_usados).toBe(6)
  })

  it('stays quiet when the total matches the period within rounding', () => {
    // Here the adeudo (6,481.55) and the payment (-6,481.00) nearly
    // cancel, so the total lands $0.55 from the period cost.
    expect(parseReceiptJson(JSON.stringify(OSVALDO))!.advertencias).toBe('')
  })

  it('warns — but still uses the period — when the customer owes', () => {
    // Same bill, one bimester behind: the total carries the debt.
    const r = parseReceiptJson(
      JSON.stringify({
        ...OSVALDO,
        importe_total_a_pagar_mxn: 16718.85,
      }),
    )!
    expect(r.costo_periodo_mxn).toBeCloseTo(10237.3, 2)
    expect(r.advertencias).toMatch(/adeudo|saldo a favor/i)
  })

  it('keeps an existing warning and appends the mismatch', () => {
    const r = parseReceiptJson(
      JSON.stringify({
        ...OSVALDO,
        advertencias: 'la página 2 se ve borrosa',
        importe_total_a_pagar_mxn: 16718.85,
      }),
    )!
    expect(r.advertencias).toContain('la página 2 se ve borrosa')
    expect(r.advertencias).toMatch(/adeudo/i)
  })

  it('works without DAP, which not every receipt prints', () => {
    const r = parseReceiptJson(
      JSON.stringify({
        ...OSVALDO,
        importe_dap_mxn: null,
        importe_total_a_pagar_mxn: 9814.27,
      }),
    )!
    expect(r.importe_dap_mxn).toBeNull()
    expect(r.costo_periodo_mxn).toBeCloseTo(9814.27, 2)
    expect(r.advertencias).toBe('')
  })

  it('leaves the cost null when the period charge is unreadable', () => {
    // A total on its own is never enough — that is the whole trap.
    const r = parseReceiptJson(
      JSON.stringify({
        ...OSVALDO,
        importe_periodo_mxn: null,
        importe_dap_mxn: null,
      }),
    )!
    expect(r.costo_periodo_mxn).toBeNull()
    expect(r.importe_total_a_pagar_mxn).toBe(10237.85)
  })

  it('preserves the importe history slot-for-slot, nulls included', () => {
    const r = parseReceiptJson(
      JSON.stringify({
        ...OSVALDO,
        historial_bimestres_importe_mxn: [6481, null, 5589, 'ilegible', 9173],
      }),
    )!
    // The third kWh reading and the third importe must still describe
    // the same bimester — no compaction.
    expect(r.historial_bimestres_importe_mxn).toEqual([
      6481,
      null,
      5589,
      null,
      9173,
    ])
    expect(r.historial_bimestres_kwh).toHaveLength(5)
  })

  it('caps the importe history at five, like the kWh one', () => {
    const r = parseReceiptJson(
      JSON.stringify({
        ...OSVALDO,
        historial_bimestres_importe_mxn: [1, 2, 3, 4, 5, 6, 7, 8],
      }),
    )!
    expect(r.historial_bimestres_importe_mxn).toEqual([1, 2, 3, 4, 5])
  })

  it('defaults the money fields when the model omits them entirely', () => {
    const r = parseReceiptJson(
      JSON.stringify({
        consumo_periodo_actual_kwh: 1450,
        historial_bimestres_kwh: [1400],
      }),
    )!
    expect(r.importe_periodo_mxn).toBeNull()
    expect(r.costo_periodo_mxn).toBeNull()
    expect(r.historial_bimestres_importe_mxn).toEqual([])
  })
})

describe('isPlausibleAverage', () => {
  it('accepts normal residential/commercial ranges', () => {
    expect(isPlausibleAverage(950)).toBe(true)
    expect(isPlausibleAverage(2560)).toBe(true)
  })
  it('rejects misread extremes', () => {
    expect(isPlausibleAverage(3)).toBe(false)
    expect(isPlausibleAverage(50_000)).toBe(false)
  })
})

describe('inferPropertyType', () => {
  it('maps residential tariffs to Casa', () => {
    expect(inferPropertyType('1')).toBe('Casa')
    expect(inferPropertyType('1A')).toBe('Casa')
    expect(inferPropertyType('1f')).toBe('Casa') // case-insensitive
    expect(inferPropertyType('DAC')).toBe('Casa')
  })

  it('maps small-business tariff to Negocio', () => {
    expect(inferPropertyType('PDBT')).toBe('Negocio')
  })

  it('maps large-demand tariffs to Industria', () => {
    expect(inferPropertyType('GDMTH')).toBe('Industria')
    expect(inferPropertyType('GDBT')).toBe('Industria')
  })

  it('returns null for missing or unrecognized codes rather than guessing', () => {
    expect(inferPropertyType(null)).toBeNull()
    expect(inferPropertyType('')).toBeNull()
    expect(inferPropertyType('XYZ')).toBeNull()
  })
})

describe('formatReceiptNote — the review gate', () => {
  // Fabiola's bill, the one that went wrong: 2,545 kWh this bimester on
  // top of a year that includes a 216 kWh period, when the house sat
  // empty. It prices at 8 panels and must not go out unasked.
  const vacancia = () =>
    extraction({
      consumo_periodo_actual_kwh: 2545,
      historial_bimestres_kwh: [1126, 879, 1067, 1485, 216],
      cantidad_periodos_usados: 6,
      promedio_bimestral_kwh: 1220,
      costo_periodo_mxn: 8304.21,
      tarifa: '1D',
    })

  it('orders the bot to ask, and not to quote, on an irregular history', () => {
    const note = formatReceiptNote(vacancia())
    expect(note).toContain('consumo_irregular')
    expect(note).toContain('216 kWh')
    expect(note).toContain('NO des precio')
    expect(note).toContain('desocupada')
  })

  it('withholds the projection the PDF would have carried', () => {
    // The savings lines exist to keep chat and document in agreement.
    // With no document going out, handing them over just invites the
    // bot to quote the numbers it was told not to quote.
    const note = formatReceiptNote(vacancia())
    expect(note).not.toContain('proyeccion_25_anios')
    expect(note).not.toContain('se_paga_solo_en')
  })

  it('tells the bot to answer the customer and re-ask, not to stonewall', () => {
    // Gregori replied to the question with a question of his own. The
    // bot answered it and quoted anyway; the fix must not overcorrect
    // into refusing to answer him.
    expect(formatReceiptNote(vacancia())).toContain('financiamiento')
  })

  it('asks for page 1 instead when that is what is missing', () => {
    const note = formatReceiptNote(
      extraction({
        consumo_periodo_actual_kwh: null,
        historial_bimestres_kwh: [1126, 879, 1067, 1485, 1200],
        cantidad_periodos_usados: 5,
        promedio_bimestral_kwh: 1151,
      }),
    )
    expect(note).toContain('lectura_incompleta')
    expect(note).toContain('PRIMERA página')
    expect(note).toContain('NO des precio')
  })

  it('leaves a clean reading alone', () => {
    const note = formatReceiptNote(
      extraction({
        consumo_periodo_actual_kwh: 2944,
        historial_bimestres_kwh: [2177, 1487, 1447, 1966, 2788],
        cantidad_periodos_usados: 6,
        promedio_bimestral_kwh: 2135,
        costo_periodo_mxn: 10237.3,
      }),
    )
    expect(note).not.toContain('NO des precio')
    expect(note).toContain('Usa el promedio contra tu tabla')
  })

  // The mirror of the vacancy case. A bimester towering over the rest
  // drags the average UP a tier, so the error is billed to the customer
  // rather than absorbed by the company — the one direction the old
  // check could not see.
  const inflado = () =>
    extraction({
      consumo_periodo_actual_kwh: 880,
      historial_bimestres_kwh: [900, 850, 800, 950, 5200],
      cantidad_periodos_usados: 6,
      promedio_bimestral_kwh: 1597,
      costo_periodo_mxn: 3611.16,
      tarifa: '1D',
    })

  it('orders the bot to ask, and not to quote, on an inflated bimester', () => {
    const note = formatReceiptNote(inflado())
    expect(note).toContain('consumo_irregular_alto')
    expect(note).toContain('5200 kWh')
    expect(note).toContain('NO des precio')
    // The low-side copy must not leak into the high-side branch: telling
    // this customer their house looks empty is nonsense.
    expect(note).not.toContain('desocupada')
  })

  it('withholds the projection on an inflated bimester too', () => {
    const note = formatReceiptNote(inflado())
    expect(note).not.toContain('proyeccion_25_anios')
    expect(note).not.toContain('se_paga_solo_en')
  })

  it('still answers whatever else the customer asked', () => {
    expect(formatReceiptNote(inflado())).toContain('financiamiento')
  })
})

// ------------------------------------------------------------------
// Tony's bill, the one that produced two contradictory messages: a
// clean 1,036 kWh year that prices at 8 panels, with the LOW bimesters
// a year back and the high ones most recent. The pricing layer read it
// correctly and shipped the PDF; the model, handed the same history as
// a bare comma-list, read it left-to-right as a timeline, announced
// that "the last few months are low", and asked the customer to explain
// a slump that never happened — with the proposal landing underneath
// the question.
// ------------------------------------------------------------------
const tony = () =>
  extraction({
    consumo_periodo_actual_kwh: 1725,
    periodo_actual: 'del 12 JUN 26 al 13 AGO 26',
    historial_bimestres_kwh: [1352, 646, 477, 820, 1200],
    historial_bimestres_periodo: [
      'del 10 ABR 26 al 12 JUN 26',
      'del 10 FEB 26 al 10 ABR 26',
      'del 11 DIC 25 al 10 FEB 26',
      'del 10 OCT 25 al 11 DIC 25',
      'del 12 AGO 25 al 10 OCT 25',
    ],
    cantidad_periodos_usados: 6,
    promedio_bimestral_kwh: 1036,
    costo_periodo_mxn: 4344.93,
    tarifa: '1D',
  })

describe('formatReceiptNote — reading the history in the right direction', () => {
  it('marries every figure to the bimester it belongs to', () => {
    const note = formatReceiptNote(tony())
    expect(note).toContain('1352 (del 10 ABR 26 al 12 JUN 26)')
    expect(note).toContain('1200 (del 12 AGO 25 al 10 OCT 25)')
  })

  it('says which end of the list is recent, so it cannot be read backwards', () => {
    const note = formatReceiptNote(tony())
    expect(note).toContain('del MÁS RECIENTE al MÁS ANTIGUO')
    expect(note).toContain('el primero de esa lista es el bimestre pasado')
  })

  it('anchors the current period to its own dates', () => {
    expect(formatReceiptNote(tony())).toContain(
      '1725 (el bimestre que se está cobrando ahora, del 12 JUN 26 al 13 AGO 26)',
    )
  })

  it('still labels the rows it has when the dates were unreadable', () => {
    const note = formatReceiptNote({
      ...tony(),
      historial_bimestres_periodo: [null, null, null, null, null],
    })
    expect(note).toContain('el recibo no traía fechas legibles')
  })
})

describe('formatReceiptNote — one decision, not two', () => {
  it('tells the model the PDF is already on its way', () => {
    // The document is sent by code seconds after the reply lands, from a
    // verdict the model never sees. Unsaid, the model spent that turn
    // asking a question and the proposal went out under it.
    const note = formatReceiptNote(tony())
    expect(note).toContain('SE ENVÍA automáticamente')
    expect(note).toContain('NO le digas que se la vas a preparar')
  })

  it('hands over the resolved system instead of making the model map it', () => {
    // 1,036 kWh is the 1,025-1,344 band: 8 panels at $75,500. The model
    // used to derive this from a table in its prompt, and a turn where
    // it got the mapping wrong is a message that contradicts the PDF.
    const note = formatReceiptNote(tony())
    expect(note).toContain('sistema_cotizado: 8 paneles')
    expect(note).toContain('NO los recalcules')
  })

  it('gives the model a way to stop the send when it needs to ask first', () => {
    const note = formatReceiptNote(tony())
    expect(note).toContain('[ESPERAR: motivo breve]')
    expect(note).toContain('el PDF NO sale en este turno')
  })

  it('offers no such marker on a turn that was never going to send one', () => {
    // The review gate already forbids quoting here. Handing the model a
    // second lever over a document that is not moving is noise.
    const note = formatReceiptNote(
      extraction({
        consumo_periodo_actual_kwh: 2545,
        historial_bimestres_kwh: [1126, 879, 1067, 1485, 216],
        cantidad_periodos_usados: 6,
        promedio_bimestral_kwh: 1220,
        costo_periodo_mxn: 8304.21,
      }),
    )
    expect(note).not.toContain('[ESPERAR')
  })
})

// ------------------------------------------------------------------
// Fernando's bill: two phone photos, every kWh legible and a clean
// 1,853 kWh year — 12 panels — but "Fac. del Periodo" too blurry to
// read. The note said nothing about the document, the model reached for
// the account's quote template ("Te comparto el PDF con todos los
// detalles"), and the PDF was skipped for want of a peso amount. When he
// asked to see it, the bot promised it again.
// ------------------------------------------------------------------
const fernando = () =>
  extraction({
    consumo_periodo_actual_kwh: 1486,
    periodo_actual: '25 NOV 25 - 23 ENE 26',
    historial_bimestres_kwh: [1920, 2637, 2107, 1640, 1325],
    cantidad_periodos_usados: 6,
    promedio_bimestral_kwh: 1853,
    importe_total_a_pagar_mxn: 5756,
    historial_bimestres_importe_mxn: [7781, 9453, 9037, 3735, 4829],
    costo_periodo_mxn: null,
    tarifa: '1',
    advertencias: 'Fac. del Periodo y DAP no se alcanzan a leer.',
  })

describe('formatReceiptNote — never a promise without a document', () => {
  it('asks for a clearer page 1 when only the amount failed to read', () => {
    const note = formatReceiptNote(fernando())
    expect(note).toContain('importe_no_legible')
    expect(note).toContain('NO se enviará PDF')
    expect(note).toContain('PRIMERA página')
    expect(note).toContain('NO des precio, ni número de paneles')
  })

  it('hands over no panel count and no shipping promise to repeat', () => {
    const note = formatReceiptNote(fernando())
    expect(note).not.toContain('sistema_cotizado')
    expect(note).not.toContain('SE ENVÍA automáticamente')
    expect(note).not.toContain('[ESPERAR')
    // The line that sent the model to its own price table — and from
    // there to the template that promises a PDF.
    expect(note).not.toContain('Usa el promedio contra tu tabla')
  })

  it('says no document goes out on every other turn that sends none', () => {
    const onePeriod = formatReceiptNote(
      extraction({
        consumo_periodo_actual_kwh: 1450,
        cantidad_periodos_usados: 1,
        promedio_bimestral_kwh: 1450,
      }),
    )
    const unreadable = formatReceiptNote(
      extraction({ advertencias: 'la imagen no es un recibo de CFE' }),
    )
    for (const note of [onePeriod, unreadable]) {
      expect(note).toContain('NO se envía ninguna propuesta en PDF')
      expect(note).toContain('no des número de paneles ni precio')
      expect(note).not.toContain('Usa el promedio contra tu tabla')
    }
  })

  it('says a person prepares the quote when the consumption is past the table', () => {
    // The dispatcher hands these to a person; the message has to agree.
    const note = formatReceiptNote(
      extraction({
        consumo_periodo_actual_kwh: 9000,
        cantidad_periodos_usados: 6,
        promedio_bimestral_kwh: 9000,
      }),
    )
    expect(note).toContain('consumo_fuera_de_tabla')
    expect(note).toContain('un compañero')
    expect(note).toContain('NO se envía ninguna propuesta en PDF')
  })

  it('still says a priced bill with its amount is on its way', () => {
    const note = formatReceiptNote({ ...fernando(), costo_periodo_mxn: 5988 })
    expect(note).toContain('sistema_cotizado: 12 paneles')
    expect(note).toContain('SE ENVÍA automáticamente')
    expect(note).not.toContain('importe_no_legible')
    expect(note).not.toContain('NO se envía ninguna propuesta')
  })
})

// ------------------------------------------------------------------
// The household that had just moved in: an empty house for five
// bimesters, then 2,383 kWh. Asked whether that bimester was real, the
// customer said "así será", and the bot sent a 4-panel proposal priced
// on the 444 kWh average with the bill "bajando a $65".
// ------------------------------------------------------------------
const mudanza = () =>
  extraction({
    consumo_periodo_actual_kwh: 2383,
    periodo_actual: '20 JUL 26 - 18 SEP 26',
    historial_bimestres_kwh: [103, 65, 36, 38, 38],
    cantidad_periodos_usados: 6,
    promedio_bimestral_kwh: 444,
    costo_periodo_mxn: 7565.43,
    tarifa: '1D',
  })

describe('formatReceiptNote — a household that outgrew its history', () => {
  it('asks whether they just moved in, and quotes nothing', () => {
    const note = formatReceiptNote(mudanza())
    expect(note).toContain('consumo_actual_muy_superior')
    expect(note).toContain('2383 kWh')
    expect(note).toContain('apenas se mudó')
    expect(note).toContain('NO des precio, ni número de paneles')
    expect(note).toContain('NO se enviará PDF')
  })

  it('hands over no tier for the undersized average', () => {
    const note = formatReceiptNote(mudanza())
    expect(note).not.toContain('sistema_cotizado')
    expect(note).not.toContain('SE ENVÍA automáticamente')
  })
})

describe('formatHeldQuoteNote — the turn the answer arrives on', () => {
  const held = () =>
    extraction({
      consumo_periodo_actual_kwh: 2545,
      historial_bimestres_kwh: [1126, 879, 1067, 1485, 216],
      historial_bimestres_periodo: [null, null, null, null, null],
      cantidad_periodos_usados: 6,
      promedio_bimestral_kwh: 1220,
      costo_periodo_mxn: 8304.21,
      tarifa: '1D',
    })

  it('puts the reading back in front of the model', () => {
    // The whole point. The note that carried these numbers lived for one
    // turn and was never persisted, so by the time the customer said
    // "así gasto siempre" the model had nothing left and answered with a
    // panel count it invented.
    const note = formatHeldQuoteNote(held(), {
      reason: 'anomalous_history',
      askedCount: 1,
    })!
    expect(note).toContain('promedio_bimestral_kwh: 1220')
    expect(note).toContain('sistema_cotizado: 8 paneles')
    expect(note).toContain('proyeccion_25_anios')
    expect(note).toContain('Nunca inventes un número de paneles')
  })

  it('reminds the model what it asked, so the answer has a question', () => {
    const note = formatHeldQuoteNote(held(), {
      reason: 'anomalous_history',
      askedCount: 1,
    })!
    expect(note).toContain('pregunta_pendiente')
    expect(note).toContain('desocupada')
  })

  it('carries both verdict markers, so the quote can be released or buried', () => {
    const note = formatHeldQuoteNote(held(), {
      reason: 'anomalous_history',
      askedCount: 1,
    })!
    expect(note).toContain('[CONSUMO: NORMAL]')
    expect(note).toContain('[CONSUMO: ATIPICO]')
  })

  it('quotes the model its own words when the model is what parked it', () => {
    const note = formatHeldQuoteNote(held(), {
      reason: 'model',
      detail: 'confirmar si el historial es de esta casa',
      askedCount: 1,
    })!
    expect(note).toContain('tú mismo pediste esperar')
    expect(note).toContain('confirmar si el historial es de esta casa')
  })

  it('re-asks for page 1 and offers no verdict marker when a photo is what is missing', () => {
    // That hold is released by an image arriving, which takes the
    // ordinary path. There is nothing here for a marker to decide.
    const note = formatHeldQuoteNote(
      extraction({
        consumo_periodo_actual_kwh: null,
        historial_bimestres_kwh: [1126, 879, 1067, 1485, 1200],
        cantidad_periodos_usados: 5,
        promedio_bimestral_kwh: 1151,
        costo_periodo_mxn: 4200,
      }),
      { reason: 'missing_current_period', askedCount: 1 },
    )!
    expect(note).toContain('PRIMERA página')
    expect(note).toContain('NO des precio')
    expect(note).not.toContain('[CONSUMO:')
  })

  it('never offers the proposal back to a household that outgrew its history', () => {
    // The answer the old note waited for — "sí, así será" — was the one
    // that released the 4-panel proposal. This hold has no release, so
    // the note carries neither the tier nor the marker that would ask
    // for one.
    const note = formatHeldQuoteNote(mudanza(), {
      reason: 'current_outgrows_history',
      askedCount: 1,
    })!
    expect(note).toContain('Conteste lo que conteste, NO cotices')
    expect(note).toContain('[CONSUMO: ATIPICO]')
    expect(note).not.toContain('[CONSUMO: NORMAL]')
    expect(note).not.toContain('sistema_cotizado')
    expect(note).not.toContain('proyeccion_25_anios')
    expect(note).not.toContain('cotización LISTA')
  })

  it('answers "¿y el PDF?" with what is missing, not with a promise', () => {
    // Fernando's second message was "Quisiera ver el pdf antes". With
    // nothing in context the bot answered "te comparto el PDF" and
    // attached nothing.
    const note = formatHeldQuoteNote(fernando(), {
      reason: 'missing_amount',
      askedCount: 1,
    })!
    expect(note).toContain('importe en pesos')
    expect(note).toContain('todavía NO se le ha enviado el PDF')
    expect(note).toContain('no le digas que le compartes o le envías el PDF')
    expect(note).toContain('NO des precio ni número de paneles')
    // A photo releases this hold, not a verdict.
    expect(note).not.toContain('[CONSUMO:')
  })

  it('returns null for a reading that stopped being priceable', () => {
    expect(
      formatHeldQuoteNote(extraction({ promedio_bimestral_kwh: null }), {
        reason: 'anomalous_history',
        askedCount: 1,
      }),
    ).toBeNull()
  })
})

describe('formatStalledQuoteNote', () => {
  it('drops the photo request, not a consumption question, when the amount never read', () => {
    const note = formatStalledQuoteNote('missing_amount')
    expect(note).toContain('foto legible')
    expect(note).toContain('NO le vuelvas a pedir el recibo')
    expect(note).not.toContain('por su consumo')
  })

  it('keeps the consumption wording for the holds that asked about it', () => {
    expect(formatStalledQuoteNote('anomalous_history')).toContain('por su consumo')
    expect(formatStalledQuoteNote()).toContain('por su consumo')
  })
})

describe('formatReceiptNote', () => {
  it('includes the average and the do-not-mention instruction', () => {
    const note = formatReceiptNote(
      extraction({
        consumo_periodo_actual_kwh: 1450,
        historial_bimestres_kwh: [1380, 1420],
        cantidad_periodos_usados: 3,
        promedio_bimestral_kwh: 1417,
        tarifa: 'DAC',
      }),
    )
    expect(note).toContain('promedio_bimestral_kwh: 1417')
    expect(note).toContain('tarifa: DAC')
    expect(note).toContain('nunca menciones esta nota')
  })

  it('surfaces the detected city and the inferred property type, with the do-not-reask note', () => {
    const note = formatReceiptNote(
      extraction({
        consumo_periodo_actual_kwh: 1450,
        cantidad_periodos_usados: 1,
        promedio_bimestral_kwh: 1450,
        tarifa: '1A',
        ciudad: 'Cancún',
      }),
    )
    expect(note).toContain('ciudad_detectada: Cancún')
    expect(note).toContain('tipo_propiedad_sugerido: Casa')
    expect(note).toContain('no la vuelvas a preguntar')
    expect(note).toContain('no lo vuelvas a preguntar')
  })

  it('omits city/property lines when neither was detected', () => {
    const note = formatReceiptNote(extraction({ promedio_bimestral_kwh: 900 }))
    expect(note).not.toContain('ciudad_detectada')
    expect(note).not.toContain('tipo_propiedad_sugerido')
  })

  it('surfaces warnings so the model can re-ask', () => {
    const note = formatReceiptNote(
      extraction({ advertencias: 'la segunda página no es legible' }),
    )
    expect(note).toContain('no legible')
    expect(note).toContain('advertencias: la segunda página no es legible')
  })

  it('hands the model the period cost, flagged as not the total to pay', () => {
    // The prose in the chat and the numbers on the PDF have to come
    // from the same figure, or the customer sees two different answers.
    const note = formatReceiptNote(
      extraction({
        promedio_bimestral_kwh: 2135,
        costo_periodo_mxn: 10237.3,
        importe_total_a_pagar_mxn: 10237.85,
      }),
    )
    expect(note).toContain('costo_bimestral_mxn: 10237.30')
    expect(note).toContain('NO es el total a pagar')
  })
})

describe('saveReceiptData', () => {
  const ARGS = { accountId: 'acct-1', userId: 'user-1', contactId: 'contact-1' }

  it('creates the fields and writes consumo + ciudad + tipo on a fresh contact', async () => {
    const { db, fields, values } = fakeDb()
    await saveReceiptData(db, {
      ...ARGS,
      extraction: extraction({
        promedio_bimestral_kwh: 1417,
        ciudad: 'Cancún',
        tarifa: '1A',
      }),
    })

    const byName = (name: string) => fields.find((f) => f.field_name === name)
    expect(byName(CONSUMO_FIELD_NAME)).toBeTruthy()
    expect(byName(CIUDAD_FIELD_NAME)).toBeTruthy()
    expect(byName(PROPIEDAD_FIELD_NAME)).toBeTruthy()

    const valueFor = (fieldName: string) =>
      values.find((v) => v.custom_field_id === byName(fieldName)!.id)?.value
    expect(valueFor(CONSUMO_FIELD_NAME)).toBe('1417')
    expect(valueFor(CIUDAD_FIELD_NAME)).toBe('Cancún')
    expect(valueFor(PROPIEDAD_FIELD_NAME)).toBe('Casa') // tarifa 1A → residencial
  })

  it('always overwrites consumo with the newest reading', async () => {
    const field = { id: 'f-consumo', account_id: 'acct-1', field_name: CONSUMO_FIELD_NAME }
    const { db, values } = fakeDb({
      fields: [field],
      values: [{ contact_id: 'contact-1', custom_field_id: 'f-consumo', value: '900' }],
    })
    await saveReceiptData(db, {
      ...ARGS,
      extraction: extraction({ promedio_bimestral_kwh: 1500 }),
    })
    expect(values.find((v) => v.custom_field_id === 'f-consumo')?.value).toBe(
      '1500',
    )
  })

  it('never overwrites an existing ciudad — the lead form already answered it', async () => {
    const field = { id: 'f-ciudad', account_id: 'acct-1', field_name: CIUDAD_FIELD_NAME }
    const { db, values } = fakeDb({
      fields: [field],
      values: [
        { contact_id: 'contact-1', custom_field_id: 'f-ciudad', value: 'Tulum' },
      ],
    })
    await saveReceiptData(db, {
      ...ARGS,
      // The receipt was misread / belongs to a relative's house in a
      // different city — must not clobber the form's real answer.
      extraction: extraction({ ciudad: 'Cancún' }),
    })
    expect(values.find((v) => v.custom_field_id === 'f-ciudad')?.value).toBe(
      'Tulum',
    )
  })

  it('fills ciudad when the contact has none yet', async () => {
    const field = { id: 'f-ciudad', account_id: 'acct-1', field_name: CIUDAD_FIELD_NAME }
    const { db, values } = fakeDb({ fields: [field], values: [] })
    await saveReceiptData(db, {
      ...ARGS,
      extraction: extraction({ ciudad: 'Playa del Carmen' }),
    })
    expect(values.find((v) => v.custom_field_id === 'f-ciudad')?.value).toBe(
      'Playa del Carmen',
    )
  })

  it('skips implausible averages, missing ciudad, and unmapped tariffs', async () => {
    const { db, values } = fakeDb()
    await saveReceiptData(db, {
      ...ARGS,
      extraction: extraction({ promedio_bimestral_kwh: 3, tarifa: 'XYZ' }),
    })
    expect(values).toHaveLength(0)
  })
})

describe('buildExtraction', () => {
  /**
   * The bill that started all of this: two cropped WhatsApp photos of a
   * Cancún house whose winter bimester reads 328 kWh. Nothing here is
   * irregular — the previous winter on the same bill read 312 — and the
   * whole year prices cleanly at 926.
   */
  const SAEZ = {
    consumo_periodo_actual_kwh: 1611,
    historial_bimestres_kwh: [1220, 683, 328, 655, 1060],
    importe_periodo_mxn: 3634.31,
    importe_dap_mxn: 156.65,
    importe_total_a_pagar_mxn: 3791.2,
    tarifa: '1D',
    ciudad: 'Cancún',
  }

  it('averages the year the same way whoever supplied the numbers', () => {
    const fromModel = parseReceiptJson(JSON.stringify(SAEZ))!
    const byHand = buildExtraction(SAEZ)
    expect(byHand).toEqual(fromModel)
    expect(byHand.promedio_bimestral_kwh).toBe(926)
    expect(byHand.cantidad_periodos_usados).toBe(6)
    expect(byHand.incluye_periodo_actual).toBe(true)
    expect(byHand.periodos_promediados_kwh).toEqual([
      1611, 1220, 683, 328, 655, 1060,
    ])
  })

  it('derives the period cost from its parts, never the headline total', () => {
    // 3,791.20 is what the customer owes, debt included; 3,790.96 is
    // what this bimester of electricity cost. The 25-year projection
    // multiplies whichever one it is given.
    expect(buildExtraction(SAEZ).costo_periodo_mxn).toBeCloseTo(3790.96, 2)
  })

  it('says so out loud when the current period never made it in', () => {
    const r = buildExtraction({
      historial_bimestres_kwh: [1220, 683, 328],
    })
    expect(r.incluye_periodo_actual).toBe(false)
    expect(r.advertencias).toContain('no se pudo leer el consumo del periodo')
  })

  it('caps the history at a year however many values arrive', () => {
    const r = buildExtraction({
      consumo_periodo_actual_kwh: 900,
      historial_bimestres_kwh: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    })
    expect(r.historial_bimestres_kwh).toHaveLength(5)
    expect(r.cantidad_periodos_usados).toBe(6)
  })

  it('yields an unpriceable reading from nothing at all', () => {
    const r = buildExtraction({})
    expect(r.promedio_bimestral_kwh).toBeNull()
    expect(r.cantidad_periodos_usados).toBe(0)
    expect(r.costo_periodo_mxn).toBeNull()
  })
})

describe('extractReceiptFromFiles — reasoning effort on the OpenAI read', () => {
  afterEach(() => vi.unstubAllGlobals())

  const files = [{ base64: 'AAAA', mimeType: 'image/jpeg' }]

  function stubOpenAi() {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '{}' } }] }),
    } as unknown as Response)
    vi.stubGlobal('fetch', fetchMock)
    return () => JSON.parse(fetchMock.mock.calls[0][1].body)
  }

  it('sends the effort the account chose for reading bills', async () => {
    const body = stubOpenAi()
    await extractReceiptFromFiles(
      {
        provider: 'openai',
        visionModel: 'gpt-6-luna',
        visionReasoningEffort: 'low',
        apiKey: 'sk-test',
      },
      files,
    )
    expect(body().reasoning_effort).toBe('low')
  })

  it('sends none when unset — the model default, as every read ran before', async () => {
    const body = stubOpenAi()
    await extractReceiptFromFiles(
      { provider: 'openai', visionModel: 'gpt-5.6-luna', apiKey: 'sk-test' },
      files,
    )
    expect(body()).not.toHaveProperty('reasoning_effort')
  })
})

describe('readReceiptConsensus — a bill is quoted only when every read agrees', () => {
  afterEach(() => vi.unstubAllGlobals())

  const files = [{ base64: 'AAAA', mimeType: 'application/pdf' }]
  const config = {
    provider: 'openai' as const,
    visionModel: 'gpt-5.6-luna',
    apiKey: 'sk-test',
  }

  /** What one read "saw": a bill whose six bimesters all read `kwh`. */
  function bill(kwh: number, extra: Record<string, unknown> = {}) {
    return {
      consumo_periodo_actual_kwh: kwh,
      historial_bimestres_kwh: [kwh, kwh, kwh, kwh, kwh],
      importe_periodo_mxn: 4000,
      ...extra,
    }
  }

  /** The provider's answers, in call order: a bill, a thrown network
   *  error, or a response with no JSON in it. */
  function stubReads(...answers: (Record<string, unknown> | Error | 'garbage')[]) {
    const fetchMock = vi.fn()
    for (const a of answers) {
      if (a instanceof Error) {
        fetchMock.mockRejectedValueOnce(a)
        continue
      }
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            { message: { content: a === 'garbage' ? 'no pude leerlo' : JSON.stringify(a) } },
          ],
        }),
      } as unknown as Response)
    }
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  const promedio = (r: Awaited<ReturnType<typeof readReceiptConsensus>>) =>
    r?.kind === 'agreed' ? r.extraction.promedio_bimestral_kwh : undefined

  it('quotes three reads that land on the same panels, on the middle average', async () => {
    const fetchMock = stubReads(bill(1100), bill(1300), bill(1200))
    const result = await readReceiptConsensus(config, files)

    expect(fetchMock).toHaveBeenCalledTimes(3)
    // 1,100, 1,200 and 1,300 are all 8 panels: the same PDF either way.
    expect(result).toMatchObject({ kind: 'agreed', reads: 3 })
    expect(promedio(result)).toBe(1200)
  })

  it('gives the bill to a person when one read of three disagrees', async () => {
    // 1,303 vs 1,501 — the real 8-vs-10 split this exists for. A
    // tiebreak would have quoted 10 here; on a bill read wrong a third of
    // the time, two of three agreeing is not enough.
    stubReads(bill(1303), bill(1501), bill(1490))
    const result = await readReceiptConsensus(config, files)

    expect(result?.kind).toBe('disputed')
    expect(
      result?.kind === 'disputed' && result.readings.map((r) => r.promedio_bimestral_kwh),
    ).toEqual([1303, 1501, 1490])
  })

  it('counts a review hold as a different answer, even on the same panels', async () => {
    // All 8 panels — but one read misses a bimester so low it holds the
    // PDF to ask about an empty house. The customer would get a question
    // instead of a quote, so the reads did not say the same thing.
    const held = bill(1300, { historial_bimestres_kwh: [1300, 1300, 1300, 1300, 200] })
    stubReads(bill(1100), held, bill(1100))
    expect((await readReceiptConsensus(config, files))?.kind).toBe('disputed')
  })

  it('carries a read that has the peso amount over one that does not', async () => {
    stubReads(
      bill(1100, { importe_periodo_mxn: null }),
      bill(1300),
      bill(1200, { importe_periodo_mxn: null }),
    )
    const result = await readReceiptConsensus(config, files)

    expect(result?.kind === 'agreed' && result.extraction.costo_periodo_mxn).toBe(4000)
    expect(promedio(result)).toBe(1300)
  })

  it('compares on the table it is given — a Cotizador project type’s own', async () => {
    const tiers: SolarTier[] = [
      { minKwh: 0, maxKwh: 1010, panels: 4, systemKw: 2.5, priceMxn: 40_000 },
      { minKwh: 1011, maxKwh: 2000, panels: 6, systemKw: 3.75, priceMxn: 60_000 },
    ]
    // 1,000, 1,020 and 1,005 are one tier on the bot's table, two on this one.
    stubReads(bill(1000), bill(1020), bill(1005))
    expect((await readReceiptConsensus(config, files))?.kind).toBe('agreed')
    stubReads(bill(1000), bill(1020), bill(1005))
    expect((await readReceiptConsensus(config, files, undefined, tiers))?.kind).toBe('disputed')
  })

  it('throws when the provider fails every read, so the Cotizador can say so', async () => {
    const down = new Error('network down')
    const fetchMock = stubReads(down, down, down)
    await expect(readReceiptConsensus(config, files)).rejects.toThrow('network down')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('makes a failed read once more', async () => {
    const fetchMock = stubReads(new Error('timeout'), bill(1200), bill(1200), bill(1200))
    const result = await readReceiptConsensus(config, files)

    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(result).toMatchObject({ kind: 'agreed', reads: 4 })
  })

  it('takes two agreeing reads over a handoff when the provider keeps failing', async () => {
    stubReads(new Error('timeout'), bill(1200), bill(1200), new Error('timeout'))
    expect((await readReceiptConsensus(config, files))?.kind).toBe('agreed')
  })

  it('does not pay for another read once the ones back disagree', async () => {
    const fetchMock = stubReads(new Error('timeout'), bill(1200), bill(1500))
    const result = await readReceiptConsensus(config, files)

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(result?.kind).toBe('disputed')
  })

  it('does not quote a lone read the others could not confirm', async () => {
    stubReads('garbage', bill(1200), 'garbage', 'garbage', 'garbage')
    expect((await readReceiptConsensus(config, files))?.kind).toBe('disputed')
  })

  it('returns null when no read parsed at all — an unreadable image, as before', async () => {
    const fetchMock = stubReads('garbage', 'garbage', 'garbage')
    expect(await readReceiptConsensus(config, files)).toBeNull()
    // Not read twice over: an image nothing could parse costs one round.
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('agrees that a photo of something else has no reading', async () => {
    // Not a bill: every read comes back empty. That is agreement, and the
    // bot asks for the receipt exactly as it did before.
    const empty = { consumo_periodo_actual_kwh: null, historial_bimestres_kwh: [] }
    stubReads(empty, empty, empty)
    const result = await readReceiptConsensus(config, files)

    expect(result?.kind).toBe('agreed')
    expect(promedio(result)).toBeNull()
  })

  it('reads nothing when there is nothing to read', async () => {
    const fetchMock = stubReads()
    expect(await readReceiptConsensus(config, [])).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('a disputed bill, told to the model and to the person', () => {
  it('gives the model no number to repeat and no resend to ask for', () => {
    const note = formatDisputedReceiptNote()
    expect(note).toContain('NO des precio, ni número de paneles')
    expect(note).toContain('NO le pidas que lo vuelva a mandar')
    expect(note).not.toMatch(/\d{3,}/)
  })

  it('tells the person what each read came to', () => {
    const reads = [
      buildExtraction({ consumo_periodo_actual_kwh: 1303, historial_bimestres_kwh: [1303, 1303] }),
      buildExtraction({ consumo_periodo_actual_kwh: 1501, historial_bimestres_kwh: [1501, 1501] }),
    ]
    expect(describeDisputedReadings(reads)).toBe(
      '1303 kWh avg → 8 panels; 1501 kWh avg → 10 panels',
    )
  })
})
