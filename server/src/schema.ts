// Drizzle schema for this space: the stock screener's tables.
//
// `stocks` holds one row per listed company in the TOPIX universe (TSE Prime
// domestic stocks). Fundamentals (EPS, ROE, growth, ...) come from the seed
// file and the daily financial refresh; `price` is refreshed daily from
// Yahoo Finance and the price-derived ratios (PER, PBR, dividend yield,
// market cap) are recomputed from the stored epsT / bps / dps and the share
// count derived at import time (`shares` = marketCap / price at seed time).
//
// `meta` holds small key/value bookkeeping: the financial data's as-of date
// and the last successful daily-update timestamp.

import { real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const stocks = sqliteTable("stocks", {
  code: text("code").primaryKey(),
  name: text("name").notNull(),
  sector: text("sector").notNull(),
  price: real("price"),
  marketCapOku: real("market_cap_oku"),
  shares: real("shares"),
  epsT: real("eps_t"),
  epsF: real("eps_f"),
  roe: real("roe"),
  roa: real("roa"),
  per: real("per"),
  perF: real("per_f"),
  pbr: real("pbr"),
  divYield: real("div_yield"),
  payout: real("payout"),
  epsGrowth: real("eps_growth"),
  revGrowth: real("rev_growth"),
  opMargin: real("op_margin"),
  debtToEquity: real("debt_to_equity"),
  bps: real("bps"),
  dps: real("dps"),
});

export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});
