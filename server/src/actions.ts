// Actions for the TOPIX stock screener.
//
// Data flow:
// - importSeed: one-time import of the bundled seed (1,131 TOPIX stocks,
//   fundamentals as of 2026-11-28, Yahoo Finance via yfinance; universe from
//   the JPX listed-securities file). Runs once after publish; a no-op when
//   rows already exist, so user data is never wiped.
// - getStocks: the read the client uses. Serves DB rows plus the
//   bookkeeping meta (financial as-of date, last update time).
// - refreshOnOpen: called by the client every time the screener is opened
//   (and by the manual update button). There is no scheduled batch: data is
//   fetched just before use. Prices are re-fetched from Yahoo Finance's
//   spark endpoint (batches of 20 symbols, the endpoint's limit) only when
//   the stored prices are stale (over 15 minutes old, or when forced);
//   PER / PBR / dividend yield / market cap are recomputed from the stored
//   epsT / bps / dps / share count. When the financial data is from a
//   previous day, it also starts (at most once a day) the agent task that
//   re-collects the fundamentals and saves them through applyFinancials.
//   Stocks whose price fetch fails keep their stored price.
// - refreshDaily: kept for compatibility; performs the same refresh
//   unconditionally. No schedule calls it anymore.
// - applyFinancials: save endpoint for the refresh agent task. Upserts
//   fundamentals by code (new codes are added when name+sector are given,
//   which is how the ~420 not-yet-collected TOPIX stocks get added later)
//   and stamps the financial as-of date.

import {
defineAction,
z,
type ActionsModule,
type Ctx,
type SpaceDb,
} from "@hatch/space-sdk";
import { asc, eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { SEED_AS_OF, SEED_STOCKS, type SeedStock } from "./seed";

type Db = SpaceDb<typeof schema>;

const nullableNum = z.number().nullable();

const stockOut = z.object({
  code: z.string(),
  name: z.string(),
  sector: z.string(),
  price: nullableNum,
  marketCapOku: nullableNum,
  epsT: nullableNum,
  epsF: nullableNum,
  roe: nullableNum,
  roa: nullableNum,
  per: nullableNum,
  perF: nullableNum,
  pbr: nullableNum,
  divYield: nullableNum,
  payout: nullableNum,
  epsGrowth: nullableNum,
  revGrowth: nullableNum,
  opMargin: nullableNum,
  debtToEquity: nullableNum,
  bps: nullableNum,
  dps: nullableNum,
});

type StockRow = typeof schema.stocks.$inferSelect;

function toOut(row: StockRow): z.infer<typeof stockOut> {
  return {
    code: row.code,
    name: row.name,
    sector: row.sector,
    price: row.price,
    marketCapOku: row.marketCapOku,
    epsT: row.epsT,
    epsF: row.epsF,
    roe: row.roe,
    roa: row.roa,
    per: row.per,
    perF: row.perF,
    pbr: row.pbr,
    divYield: row.divYield,
    payout: row.payout,
    epsGrowth: row.epsGrowth,
    revGrowth: row.revGrowth,
    opMargin: row.opMargin,
    debtToEquity: row.debtToEquity,
    bps: row.bps,
    dps: row.dps,
  };
}

function deriveShares(
  price: number | null,
  marketCapOku: number | null,
): number | null {
  if (price != null && price > 0 && marketCapOku != null) {
    return (marketCapOku * 1e8) / price;
  }
  return null;
}

// PER / PBR / dividend yield / market cap implied by a price and the stored
// per-share fundamentals. Mirrors how Yahoo reports them: no PER when EPS
// is not positive.
function derivedFromPrice(
  price: number | null,
  epsT: number | null,
  bps: number | null,
  dps: number | null,
  shares: number | null,
  fallbackYield: number | null,
  fallbackCap: number | null,
): {
  per: number | null;
  pbr: number | null;
  divYield: number | null;
  marketCapOku: number | null;
} {
  if (price == null || price <= 0) {
    return { per: null, pbr: null, divYield: fallbackYield, marketCapOku: fallbackCap };
  }
  return {
    per: epsT != null && epsT > 0 ? price / epsT : null,
    pbr: bps != null && bps !== 0 ? price / bps : null,
    divYield: dps != null ? (dps / price) * 100 : fallbackYield,
    marketCapOku:
      shares != null ? Math.round((price * shares) / 1e8) : fallbackCap,
  };
}

function metaUpsert(db: Db, key: string, value: string) {
  return db
    .insert(schema.meta)
    .values({ key, value })
    .onConflictDoUpdate({
      target: schema.meta.key,
      set: { value },
    });
}

async function runBatch(db: Db, statements: BatchItem<"sqlite">[]) {
  for (let i = 0; i < statements.length; i += 200) {
    const slice = statements.slice(i, i + 200);
    const [first, ...rest] = slice;
    if (first) {
      await db.batch([first, ...rest]);
    }
  }
}

async function readMeta(db: Db): Promise<Map<string, string>> {
  const rows = await db.select().from(schema.meta);
  return new Map(rows.map((r) => [r.key, r.value]));
}

// Prices older than this are re-fetched when the screener is opened. Yahoo
// prices are already ~20 minutes delayed, so a shorter window buys nothing.
const PRICE_STALE_MS = 15 * 60 * 1000;

function todayInTokyo(): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

// Fetches the latest price for every stock from Yahoo Finance's spark
// endpoint, recomputes the price-derived ratios, and stamps the update
// meta. Stocks whose fetch fails keep their stored price.
async function refreshPrices(
  db: Db,
): Promise<{ updated: number; total: number }> {
  const rows = await db.select().from(schema.stocks);

  // Yahoo Finance spark endpoint: at most 20 symbols per request.
  const priceMap = new Map<string, number>();
  const chunks: string[][] = [];
  for (let i = 0; i < rows.length; i += 20) {
    chunks.push(rows.slice(i, i + 20).map((r) => r.code));
  }
  const CONCURRENCY = 5;
  for (let i = 0; i < chunks.length; i += CONCURRENCY) {
    const group = chunks.slice(i, i + CONCURRENCY);
    await Promise.all(
      group.map(async (chunk) => {
        try {
          const symbols = chunk.map((c) => `${c}.T`).join(",");
          const res = await fetch(
            `https://query2.finance.yahoo.com/v7/finance/spark?symbols=${encodeURIComponent(symbols)}&range=1d&interval=1d`,
            {
              headers: {
                "User-Agent":
                  "Mozilla/5.0 (compatible; MuseStockScreener/1.0)",
              },
              signal: AbortSignal.timeout(25000),
            },
          );
          if (!res.ok) return;
          const data = (await res.json()) as {
            spark?: { result?: SparkItem[] };
          };
          for (const item of data.spark?.result ?? []) {
            const price = item.response?.[0]?.meta?.regularMarketPrice;
            if (item.symbol && typeof price === "number" && price > 0) {
              priceMap.set(item.symbol.replace(/\.T$/, ""), price);
            }
          }
        } catch {
          // Chunk failed: those stocks keep their stored prices.
        }
      }),
    );
  }

  const statements: BatchItem<"sqlite">[] = [];
  let updated = 0;
  for (const row of rows) {
    const price = priceMap.get(row.code);
    if (price == null) continue;
    updated += 1;
    const derived = derivedFromPrice(
      price,
      row.epsT,
      row.bps,
      row.dps,
      row.shares,
      row.divYield,
      row.marketCapOku,
    );
    statements.push(
      db
        .update(schema.stocks)
        .set({
          price,
          per: derived.per,
          pbr: derived.pbr,
          divYield: derived.divYield,
          marketCapOku: derived.marketCapOku,
        })
        .where(eq(schema.stocks.code, row.code)),
    );
  }
  const nowIso = new Date().toISOString();
  statements.push(metaUpsert(db, "data_updated_at", nowIso));
  statements.push(metaUpsert(db, "price_updated_at", nowIso));
  statements.push(metaUpsert(db, "price_updated_count", String(updated)));
  statements.push(metaUpsert(db, "price_total_count", String(rows.length)));
  await runBatch(db, statements);
  return { updated, total: rows.length };
}

// Starts the agent task that re-collects fundamentals. Unless forced, it
// runs at most once per Tokyo calendar day and only when the stored
// financial data is from a previous day.
async function startFinancialRefresh(
  ctx: Ctx,
  db: Db,
  force: boolean,
): Promise<boolean> {
  const today = todayInTokyo();
  if (!force) {
    const meta = await readMeta(db);
    const asOf = meta.get("financial_as_of");
    if (asOf != null && asOf >= today) return false;
    if (meta.get("financial_refresh_started_on") === today) return false;
  }
  try {
    await ctx.agent.spawnTask(FINANCIAL_REFRESH_TASK, {
      expectsAction: "applyFinancials",
    });
  } catch {
    return false;
  }
  await metaUpsert(db, "financial_refresh_started_on", today);
  return true;
}

interface SparkItem {
  symbol?: string;
  response?: Array<{ meta?: { regularMarketPrice?: number } }>;
}

const FINANCIAL_REFRESH_TASK = [
  "あなたは日本株スクリーナー（slug: ri-ben-zhu-sukurina-2）の日次財務データ更新タスクです。",
  "目的: TOPIX対象（東証プライム内国株式）の全銘柄について、財務指標を最新化し、アーティファクトの applyFinancials アクションで保存すること。",
  "",
  "手順:",
  "1. ユニバースは ~/workspace/stock-screener/topix_universe.json（code, name, sector33 の1,553銘柄。現在のDB未収載の銘柄も含む）。",
  "2. 取得方法は実績のある ~/workspace/stock-screener/fetch_topix.py / retry_topix.py と同じ Python yfinance 方式を使う。Yahoo Finance はレート制限があるため単一スレッド＋銘柄間にスリープを入れ、失敗銘柄は時間を置いて1回だけ再試行する。取得できない銘柄・項目は無理に埋めず、欠損のままにする（推測値・サンプル値は絶対に入れない）。",
  "3. 取得できたら artifact の applyFinancials アクションを呼ぶ。引数: { asOf: 今日の日付（Asia/Tokyo, YYYY-MM-DD）, stocks: [...] }。1回の呼び出しは最大300銘柄までとし、分割して全銘柄分を送る。各銘柄のフィールド: code, name, sector（sector33の値）, price, marketCapOku（時価総額・億円）, epsT, epsF, roe（%）, roa（%）, perF, payout（%）, epsGrowth（%）, revGrowth（%）, opMargin（%）, debtToEquity, bps, dps。取得できなかった項目は null か省略する。",
  "4. 全バッチを送り終えたら、成功件数と失敗件数を簡潔に報告して終了する。",
].join("\n");

const getStocksResponse = z.object({
  stocks: z.array(stockOut),
  financialAsOf: z.string().nullable(),
  dataUpdatedAt: z.string().nullable(),
  priceUpdatedCount: z.number().nullable(),
  priceTotalCount: z.number().nullable(),
});

const importSeedResponse = z.object({
  ok: z.literal(true),
  inserted: z.number(),
});

const refreshDailyResponse = z.object({
  ok: z.literal(true),
  priceUpdated: z.number(),
  priceTotal: z.number(),
  financialTaskStarted: z.boolean(),
});

const refreshOnOpenResponse = z.object({
  ok: z.literal(true),
  pricesRefreshed: z.boolean(),
  priceUpdated: z.number(),
  priceTotal: z.number(),
  financialRefreshStarted: z.boolean(),
});

const applyFinancialsResponse = z.object({
  ok: z.literal(true),
  applied: z.number(),
});

const optNum = z.number().nullable().optional();

export const Actions = {
  getStocks: defineAction({
    description:
      "Returns every stock row in the screener plus the financial as-of date and last daily-update timestamp.",
    request: z.object({}),
    response: getStocksResponse,
    async handler(ctx): Promise<z.infer<typeof getStocksResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.stocks)
        .orderBy(asc(schema.stocks.code));
      const meta = await readMeta(db);
      const num = (key: string): number | null => {
        const v = meta.get(key);
        if (v == null) return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      return {
        stocks: rows.map(toOut),
        financialAsOf: meta.get("financial_as_of") ?? null,
        dataUpdatedAt: meta.get("data_updated_at") ?? null,
        priceUpdatedCount: num("price_updated_count"),
        priceTotalCount: num("price_total_count"),
      };
    },
  }),

  importSeed: defineAction({
    description:
      "Imports the bundled TOPIX seed data (1,131 stocks, fundamentals as of 2026-11-28) into the database once; does nothing when rows already exist.",
    request: z.object({}),
    response: importSeedResponse,
    async handler(ctx): Promise<z.infer<typeof importSeedResponse>> {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ code: schema.stocks.code })
        .from(schema.stocks)
        .limit(1);
      if (existing.length > 0) {
        return { ok: true, inserted: 0 };
      }
      const values = SEED_STOCKS.map((s: SeedStock) => ({
        code: s.code,
        name: s.name,
        sector: s.sector,
        price: s.price,
        marketCapOku: s.marketCapOku,
        shares: deriveShares(s.price, s.marketCapOku),
        epsT: s.epsT,
        epsF: s.epsF,
        roe: s.roe,
        roa: s.roa,
        per: s.per,
        perF: s.perF,
        pbr: s.pbr,
        divYield: s.divYield,
        payout: s.payout,
        epsGrowth: s.epsGrowth,
        revGrowth: s.revGrowth,
        opMargin: s.opMargin,
        debtToEquity: s.debtToEquity,
        bps: s.bps,
        dps: s.dps,
      }));
      for (let i = 0; i < values.length; i += 200) {
        await db.insert(schema.stocks).values(values.slice(i, i + 200));
      }
      await db
        .insert(schema.meta)
        .values([
          { key: "financial_as_of", value: SEED_AS_OF },
          {
            key: "data_updated_at",
            value: new Date(`${SEED_AS_OF}T00:00:00+09:00`).toISOString(),
          },
        ])
        .onConflictDoNothing();
      ctx.invalidateQueries();
      return { ok: true, inserted: values.length };
    },
  }),

  refreshOnOpen: defineAction({
    description:
      "Called when the screener is opened (or the update button is pressed): re-fetches prices from Yahoo Finance when the stored prices are stale or forced, and starts the once-a-day fundamentals re-collection when the financial data is from a previous day.",
    request: z.object({ force: z.boolean().optional() }),
    response: refreshOnOpenResponse,
    async handler(ctx, args): Promise<z.infer<typeof refreshOnOpenResponse>> {
      const db = ctx.db<typeof schema>();
      const meta = await readMeta(db);
      const count = (key: string): number => {
        const n = Number(meta.get(key));
        return Number.isFinite(n) ? n : 0;
      };
      const lastPriceAt =
        meta.get("price_updated_at") ?? meta.get("data_updated_at");
      const lastMs = lastPriceAt ? Date.parse(lastPriceAt) : Number.NaN;
      const stale =
        args.force === true ||
        !Number.isFinite(lastMs) ||
        Date.now() - lastMs > PRICE_STALE_MS;

      let pricesRefreshed = false;
      let priceUpdated = count("price_updated_count");
      let priceTotal = count("price_total_count");
      if (stale) {
        const result = await refreshPrices(db);
        pricesRefreshed = true;
        priceUpdated = result.updated;
        priceTotal = result.total;
      }
      const financialRefreshStarted = await startFinancialRefresh(
        ctx,
        db,
        false,
      );
      if (pricesRefreshed || financialRefreshStarted) {
        ctx.invalidateQueries();
      }
      return {
        ok: true,
        pricesRefreshed,
        priceUpdated,
        priceTotal,
        financialRefreshStarted,
      };
    },
  }),

  refreshDaily: defineAction({
    description:
      "Full refresh (prices plus fundamentals re-collection), kept for compatibility; no schedule calls it anymore — refreshOnOpen is the entry point.",
    request: z.object({}),
    response: refreshDailyResponse,
    async handler(ctx): Promise<z.infer<typeof refreshDailyResponse>> {
      const db = ctx.db<typeof schema>();
      const { updated, total } = await refreshPrices(db);
      const financialTaskStarted = await startFinancialRefresh(ctx, db, true);
      ctx.invalidateQueries();
      return {
        ok: true,
        priceUpdated: updated,
        priceTotal: total,
        financialTaskStarted,
      };
    },
  }),

  applyFinancials: defineAction({
    description:
      "Saves re-collected fundamentals for a batch of stocks (upsert by code; new codes need name and sector) and stamps the financial as-of date.",
    request: z.object({
      asOf: z.string().min(4).max(32),
      stocks: z
        .array(
          z.object({
            code: z.string().min(1).max(8),
            name: z.string().min(1).max(128).optional(),
            sector: z.string().min(1).max(64).optional(),
            price: optNum,
            marketCapOku: optNum,
            epsT: optNum,
            epsF: optNum,
            roe: optNum,
            roa: optNum,
            perF: optNum,
            payout: optNum,
            epsGrowth: optNum,
            revGrowth: optNum,
            opMargin: optNum,
            debtToEquity: optNum,
            bps: optNum,
            dps: optNum,
          }),
        )
        .min(1)
        .max(400),
    }),
    response: applyFinancialsResponse,
    async handler(ctx, args): Promise<z.infer<typeof applyFinancialsResponse>> {
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.stocks);
      const byCode = new Map(existing.map((r) => [r.code, r]));
      const statements: BatchItem<"sqlite">[] = [];
      let applied = 0;

      for (const incoming of args.stocks) {
        const row = byCode.get(incoming.code);
        if (!row) {
          if (!incoming.name || !incoming.sector) continue;
          const price = incoming.price ?? null;
          const marketCapOku = incoming.marketCapOku ?? null;
          const shares = deriveShares(price, marketCapOku);
          const derived = derivedFromPrice(
            price,
            incoming.epsT ?? null,
            incoming.bps ?? null,
            incoming.dps ?? null,
            shares,
            null,
            marketCapOku,
          );
          statements.push(
            db.insert(schema.stocks).values({
              code: incoming.code,
              name: incoming.name,
              sector: incoming.sector,
              price,
              marketCapOku: derived.marketCapOku,
              shares,
              epsT: incoming.epsT ?? null,
              epsF: incoming.epsF ?? null,
              roe: incoming.roe ?? null,
              roa: incoming.roa ?? null,
              per: derived.per,
              perF: incoming.perF ?? null,
              pbr: derived.pbr,
              divYield: derived.divYield,
              payout: incoming.payout ?? null,
              epsGrowth: incoming.epsGrowth ?? null,
              revGrowth: incoming.revGrowth ?? null,
              opMargin: incoming.opMargin ?? null,
              debtToEquity: incoming.debtToEquity ?? null,
              bps: incoming.bps ?? null,
              dps: incoming.dps ?? null,
            }),
          );
          applied += 1;
          continue;
        }

        const price = incoming.price !== undefined ? incoming.price : row.price;
        const epsT = incoming.epsT !== undefined ? incoming.epsT : row.epsT;
        const bps = incoming.bps !== undefined ? incoming.bps : row.bps;
        const dps = incoming.dps !== undefined ? incoming.dps : row.dps;
        const marketCapOku =
          incoming.marketCapOku !== undefined
            ? incoming.marketCapOku
            : row.marketCapOku;
        const shares =
          incoming.price !== undefined || incoming.marketCapOku !== undefined
            ? (deriveShares(price, marketCapOku) ?? row.shares)
            : row.shares;
        const derived = derivedFromPrice(
          price,
          epsT,
          bps,
          dps,
          shares,
          row.divYield,
          marketCapOku,
        );

        const set: Partial<StockRow> = {
          price,
          marketCapOku: derived.marketCapOku,
          shares,
          per: derived.per,
          pbr: derived.pbr,
          divYield: derived.divYield,
        };
        if (incoming.epsT !== undefined) set.epsT = incoming.epsT;
        if (incoming.epsF !== undefined) set.epsF = incoming.epsF;
        if (incoming.roe !== undefined) set.roe = incoming.roe;
        if (incoming.roa !== undefined) set.roa = incoming.roa;
        if (incoming.perF !== undefined) set.perF = incoming.perF;
        if (incoming.payout !== undefined) set.payout = incoming.payout;
        if (incoming.epsGrowth !== undefined) set.epsGrowth = incoming.epsGrowth;
        if (incoming.revGrowth !== undefined) set.revGrowth = incoming.revGrowth;
        if (incoming.opMargin !== undefined) set.opMargin = incoming.opMargin;
        if (incoming.debtToEquity !== undefined)
          set.debtToEquity = incoming.debtToEquity;
        if (incoming.bps !== undefined) set.bps = incoming.bps;
        if (incoming.dps !== undefined) set.dps = incoming.dps;
        if (incoming.name !== undefined) set.name = incoming.name;
        if (incoming.sector !== undefined) set.sector = incoming.sector;

        statements.push(
          db
            .update(schema.stocks)
            .set(set)
            .where(eq(schema.stocks.code, incoming.code)),
        );
        applied += 1;
      }

      if (applied > 0) {
        statements.push(metaUpsert(db, "financial_as_of", args.asOf));
        statements.push(
          metaUpsert(db, "data_updated_at", new Date().toISOString()),
        );
      }
      await runBatch(db, statements);
      ctx.invalidateQueries();
      return { ok: true, applied };
    },
  }),
} satisfies ActionsModule;
