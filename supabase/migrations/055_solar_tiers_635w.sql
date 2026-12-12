-- ============================================================
-- Move the seeded price ladder to the December 2026 sheet: new prices,
-- 635 W panels, and a ceiling of 32 panels.
--
-- `src/lib/quotes/pricing.ts` carries the same change for the bot. This
-- is the Cotizador's copy of that table (041 seeded it, 047 extended
-- it), and the two move together or a quote built by hand in the CRM
-- disagrees with the one the bot sends the same customer.
--
-- Per row:
--   * price_mxn is the company's new sheet, 4 to 32 panels.
--   * system_kw is panels x 635 W. There is no wattage column: the
--     wattage is what system_kw / panels divides out to (see 041), so
--     this is the whole of the move from 625 W.
--   * 34 to 40 panels go. The new sheet stops at 32, so above 5,200 kWh
--     a person quotes, in the Cotizador as in the bot.
--
-- The kWh ranges do not move.
--
-- Scoped like 047, and stricter: only a ladder that is still exactly
-- the nineteen rows those two migrations wrote is touched. An account
-- that has changed even one price in the Cotizador keeps its whole
-- table, rather than ending up with a mix of its numbers and these.
-- A re-run finds no such ladder and does nothing.
-- ============================================================

WITH sheet(min_kwh, max_kwh, panels, old_kw, old_price, new_kw, new_price) AS (
  VALUES
    (0,    704,   4,  2.5,   43200,  2.54,  42300),
    (705,  1024,  6,  3.75,  62400,  3.81,  64700),
    (1025, 1344,  8,  5,     75500,  5.08,  77700),
    (1345, 1664, 10,  6.25,  95000,  6.35,  98800),
    (1665, 1984, 12,  7.5,   106900, 7.62,  111800),
    (1985, 2304, 14,  8.75,  127000, 8.89,  133900),
    (2305, 2624, 16, 10,     140000, 10.16, 149500),
    (2625, 2960, 18, 11.25,  161300, 11.43, 170600),
    (2961, 3280, 20, 12.5,   173150, 12.7,  186200),
    (3281, 3600, 22, 13.75,  196500, 13.97, 207300),
    (3601, 3920, 24, 15,     210800, 15.24, 221700),
    (3921, 4240, 26, 16.25,  229000, 16.51, 248500),
    (4241, 4560, 28, 17.5,   242000, 17.78, 262900),
    (4561, 4880, 30, 18.75,  264000, 19.05, 286800),
    (4881, 5200, 32, 20,     279900, 20.32, 300000),
    -- Off the new sheet: no new figures, the rows are removed.
    (5201, 5520, 34, 21.25,  299500, NULL,  NULL),
    (5521, 5840, 36, 22.5,   311300, NULL,  NULL),
    (5841, 6160, 38, 23.75,  333300, NULL,  NULL),
    (6161, 6480, 40, 25,     345200, NULL,  NULL)
),
untouched AS (
  -- Every row of the ladder is a seeded row, and all nineteen are there.
  SELECT t.project_type_id
  FROM quote_rate_tiers t
  LEFT JOIN sheet s
    ON s.min_kwh = t.min_kwh
   AND s.max_kwh = t.max_kwh
   AND s.panels = t.panels
   AND s.old_kw = t.system_kw
   AND s.old_price = t.price_mxn
  GROUP BY t.project_type_id
  HAVING COUNT(*) = 19 AND COUNT(s.panels) = 19
),
repriced AS (
  UPDATE quote_rate_tiers t
  SET system_kw = s.new_kw,
      price_mxn = s.new_price
  FROM sheet s, untouched u
  WHERE t.project_type_id = u.project_type_id
    AND t.min_kwh = s.min_kwh
    AND t.panels = s.panels
    AND s.new_price IS NOT NULL
  RETURNING t.id
)
DELETE FROM quote_rate_tiers t
USING sheet s, untouched u
WHERE t.project_type_id = u.project_type_id
  AND t.min_kwh = s.min_kwh
  AND t.panels = s.panels
  AND s.new_price IS NULL;
