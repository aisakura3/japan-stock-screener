DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE stocks (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sector TEXT NOT NULL,
  price REAL,
  market_cap_oku REAL,
  shares REAL,
  eps_t REAL,
  eps_f REAL,
  roe REAL,
  roa REAL,
  per REAL,
  per_f REAL,
  pbr REAL,
  div_yield REAL,
  payout REAL,
  eps_growth REAL,
  rev_growth REAL,
  op_margin REAL,
  debt_to_equity REAL,
  bps REAL,
  dps REAL
);
--> statement-breakpoint
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
