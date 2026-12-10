import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";

type Stock = ApiResponse<typeof api, "getStocks">["stocks"][number];
type NumField = {
  [K in keyof Stock]: Stock[K] extends number | null ? K : never;
}[keyof Stock];

// ---------------------------------------------------------------------------
// Screening conditions
// ---------------------------------------------------------------------------

type CondKey =
  | "roe"
  | "roa"
  | "opMargin"
  | "epsGrowth"
  | "revGrowth"
  | "per"
  | "pbr"
  | "divYield"
  | "payout"
  | "marketCap"
  | "debtToEquity";

interface CondDef {
  key: CondKey;
  label: string;
  field: NumField;
  op: "gte" | "lte" | "gt";
  unit: string;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  defaultOn: boolean;
}

const COND_DEFS: CondDef[] = [
  { key: "roe", label: "ROE", field: "roe", op: "gte", unit: "%", min: 0, max: 30, step: 0.5, defaultValue: 10, defaultOn: true },
  { key: "roa", label: "ROA", field: "roa", op: "gte", unit: "%", min: 0, max: 20, step: 0.5, defaultValue: 5, defaultOn: false },
  { key: "opMargin", label: "営業利益率", field: "opMargin", op: "gte", unit: "%", min: 0, max: 40, step: 0.5, defaultValue: 10, defaultOn: false },
  { key: "epsGrowth", label: "EPS成長率", field: "epsGrowth", op: "gt", unit: "%", min: -50, max: 100, step: 1, defaultValue: 0, defaultOn: true },
  { key: "revGrowth", label: "売上成長率", field: "revGrowth", op: "gte", unit: "%", min: -30, max: 50, step: 1, defaultValue: 0, defaultOn: false },
  { key: "per", label: "PER", field: "per", op: "lte", unit: "倍", min: 0, max: 60, step: 0.5, defaultValue: 20, defaultOn: true },
  { key: "pbr", label: "PBR", field: "pbr", op: "lte", unit: "倍", min: 0, max: 5, step: 0.1, defaultValue: 1.5, defaultOn: false },
  { key: "divYield", label: "配当利回り", field: "divYield", op: "gte", unit: "%", min: 0, max: 8, step: 0.1, defaultValue: 2, defaultOn: true },
  { key: "payout", label: "配当性向", field: "payout", op: "lte", unit: "%", min: 0, max: 100, step: 1, defaultValue: 50, defaultOn: false },
  { key: "marketCap", label: "時価総額", field: "marketCapOku", op: "gte", unit: "億円", min: 0, max: 100000, step: 100, defaultValue: 1000, defaultOn: false },
  { key: "debtToEquity", label: "負債資本倍率", field: "debtToEquity", op: "lte", unit: "%", min: 0, max: 300, step: 5, defaultValue: 100, defaultOn: false },
];

type CondState = Record<CondKey, { on: boolean; value: number }>;

function makeCondState(
  overrides: Partial<Record<CondKey, { on: boolean; value: number }>> = {},
): CondState {
  const state = {} as CondState;
  for (const def of COND_DEFS) {
    state[def.key] = overrides[def.key] ?? {
      on: def.defaultOn,
      value: def.defaultValue,
    };
  }
  return state;
}

const PRESETS: { name: string; state: CondState }[] = [
  { name: "おすすめ", state: makeCondState() },
  {
    name: "高配当",
    state: makeCondState({
      roe: { on: true, value: 8 },
      epsGrowth: { on: false, value: 0 },
      per: { on: false, value: 20 },
      divYield: { on: true, value: 3.5 },
      payout: { on: true, value: 70 },
    }),
  },
  {
    name: "割安",
    state: makeCondState({
      roe: { on: true, value: 8 },
      epsGrowth: { on: false, value: 0 },
      per: { on: true, value: 12 },
      pbr: { on: true, value: 1 },
      divYield: { on: false, value: 2 },
    }),
  },
  {
    name: "成長",
    state: makeCondState({
      roe: { on: true, value: 10 },
      epsGrowth: { on: true, value: 10 },
      revGrowth: { on: true, value: 5 },
      per: { on: false, value: 20 },
      divYield: { on: false, value: 2 },
    }),
  },
  {
    name: "財務堅実",
    state: makeCondState({
      roe: { on: true, value: 8 },
      roa: { on: true, value: 5 },
      opMargin: { on: true, value: 10 },
      epsGrowth: { on: false, value: 0 },
      per: { on: false, value: 20 },
      divYield: { on: false, value: 2 },
      debtToEquity: { on: true, value: 50 },
    }),
  },
];

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function fmtPrice(v: number | null): string {
  if (v == null) return "−";
  return v.toLocaleString("ja-JP", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 1,
  });
}

function fmtInt(v: number | null): string {
  if (v == null) return "−";
  return Math.round(v).toLocaleString("ja-JP");
}

function fmt2(v: number | null): string {
  if (v == null) return "−";
  return v.toFixed(2);
}

function fmtPct2(v: number | null): string {
  if (v == null) return "−";
  return `${v.toFixed(2)}%`;
}

function fmtPct1(v: number | null): string {
  if (v == null) return "−";
  return `${v.toFixed(1)}%`;
}

function fmtDateTime(iso: string | null): string {
  if (!iso) return "−";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

function fmtDateOnly(s: string | null): string {
  if (!s) return "−";
  const parts = s.split("-").map(Number);
  const [y, m, d] = parts;
  if (y && m && d) return `${y}年${m}月${d}日`;
  return s;
}

// ---------------------------------------------------------------------------
// Table columns
// ---------------------------------------------------------------------------

interface ColDef {
  key: keyof Stock;
  label: string;
  format: (v: number | null) => string;
  negRed?: boolean;
}

const COLUMNS: ColDef[] = [
  { key: "price", label: "株価（円）", format: fmtPrice },
  { key: "marketCapOku", label: "時価総額（億円）", format: fmtInt },
  { key: "epsT", label: "EPS実績", format: fmt2, negRed: true },
  { key: "epsF", label: "EPS予想", format: fmt2, negRed: true },
  { key: "roe", label: "ROE", format: fmtPct2 },
  { key: "roa", label: "ROA", format: fmtPct2 },
  { key: "opMargin", label: "営業利益率", format: fmtPct2 },
  { key: "epsGrowth", label: "EPS成長率", format: fmtPct1, negRed: true },
  { key: "revGrowth", label: "売上成長率", format: fmtPct1, negRed: true },
  { key: "per", label: "PER", format: fmt2 },
  { key: "pbr", label: "PBR", format: fmt2 },
  { key: "divYield", label: "配当利回り", format: fmtPct2 },
  { key: "payout", label: "配当性向", format: fmtPct2 },
];

const DETAIL_FIELDS: { label: string; col: ColDef }[] = [
  { label: "株価", col: { key: "price", label: "株価", format: (v) => (v == null ? "−" : `${fmtPrice(v)}円`) } },
  { label: "時価総額", col: { key: "marketCapOku", label: "時価総額", format: (v) => (v == null ? "−" : `${fmtInt(v)}億円`) } },
  { label: "EPS（実績）", col: { key: "epsT", label: "EPS実績", format: fmt2 } },
  { label: "EPS（予想）", col: { key: "epsF", label: "EPS予想", format: fmt2 } },
  { label: "ROE", col: { key: "roe", label: "ROE", format: fmtPct2 } },
  { label: "ROA", col: { key: "roa", label: "ROA", format: fmtPct2 } },
  { label: "営業利益率", col: { key: "opMargin", label: "営業利益率", format: fmtPct2 } },
  { label: "EPS成長率", col: { key: "epsGrowth", label: "EPS成長率", format: fmtPct1 } },
  { label: "売上成長率", col: { key: "revGrowth", label: "売上成長率", format: fmtPct1 } },
  { label: "PER", col: { key: "per", label: "PER", format: (v) => (v == null ? "−" : `${fmt2(v)}倍`) } },
  { label: "PER（予想）", col: { key: "perF", label: "PER予想", format: (v) => (v == null ? "−" : `${fmt2(v)}倍`) } },
  { label: "PBR", col: { key: "pbr", label: "PBR", format: (v) => (v == null ? "−" : `${fmt2(v)}倍`) } },
  { label: "配当利回り", col: { key: "divYield", label: "配当利回り", format: fmtPct2 } },
  { label: "配当性向", col: { key: "payout", label: "配当性向", format: fmtPct2 } },
  { label: "負債資本倍率", col: { key: "debtToEquity", label: "負債資本倍率", format: fmtPct1 } },
  { label: "BPS（1株純資産）", col: { key: "bps", label: "BPS", format: (v) => (v == null ? "−" : `${fmt2(v)}円`) } },
  { label: "DPS（1株配当）", col: { key: "dps", label: "DPS", format: (v) => (v == null ? "−" : `${fmt2(v)}円`) } },
];

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export function App() {
  const query = useQuery({
    queryKey: ["stocks"],
    queryFn: () => api.getStocks({}),
  });

  // Fetch fresh data just before use: opening the screener asks the server
  // to re-fetch prices when they are stale (and to re-collect fundamentals
  // when they are from a previous day). The button forces a price refresh.
  const queryClient = useQueryClient();
  const [refreshFailed, setRefreshFailed] = useState(false);
  const refresh = useMutation({
    mutationFn: async (force: boolean) =>
      await api.refreshOnOpen({ force }),
    onSuccess: () => setRefreshFailed(false),
    onError: () => setRefreshFailed(true),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["stocks"] });
    },
  });
  const refreshMutate = refresh.mutate;
  const autoRefreshStarted = useRef(false);
  useEffect(() => {
    if (autoRefreshStarted.current) return;
    autoRefreshStarted.current = true;
    refreshMutate(false);
  }, [refreshMutate]);

  const [cond, setCond] = useState<CondState>(() => makeCondState());
  const [search, setSearch] = useState("");
  const [sector, setSector] = useState("all");
  const [sortKey, setSortKey] = useState<keyof Stock>("code");
  const [sortDir, setSortDir] = useState<1 | -1>(1);
  const [selected, setSelected] = useState<Stock | null>(null);

  const stocks = useMemo(() => query.data?.stocks ?? [], [query.data]);
  const total = stocks.length;

  const sectors = useMemo(() => {
    const set = new Set(stocks.map((s) => s.sector));
    return [...set].sort((a, b) => a.localeCompare(b, "ja"));
  }, [stocks]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const active = COND_DEFS.filter((def) => {
      const st = cond[def.key];
      return st.on && Number.isFinite(st.value);
    });
    const rows = stocks.filter((s) => {
      if (sector !== "all" && s.sector !== sector) return false;
      if (
        q &&
        !s.name.toLowerCase().includes(q) &&
        !s.code.toLowerCase().includes(q)
      ) {
        return false;
      }
      for (const def of active) {
        const v = s[def.field];
        if (v == null) return false;
        const threshold = cond[def.key].value;
        if (def.op === "gte" && v < threshold) return false;
        if (def.op === "gt" && v <= threshold) return false;
        if (def.op === "lte" && v > threshold) return false;
      }
      return true;
    });
    const dir = sortDir;
    rows.sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === "string" && typeof bv === "string") {
        return av.localeCompare(bv, "ja") * dir;
      }
      return (Number(av) - Number(bv)) * dir;
    });
    return rows;
  }, [stocks, cond, search, sector, sortKey, sortDir]);

  const activePreset = useMemo(() => {
    const mine = JSON.stringify(cond);
    return PRESETS.find((p) => JSON.stringify(p.state) === mine)?.name ?? null;
  }, [cond]);

  function toggleSort(key: keyof Stock) {
    if (sortKey === key) {
      setSortDir((d) => (d === 1 ? -1 : 1));
    } else {
      setSortKey(key);
      setSortDir(key === "name" || key === "sector" || key === "code" ? 1 : -1);
    }
  }

  function resetAll() {
    setCond(makeCondState());
    setSearch("");
    setSector("all");
    setSortKey("code");
    setSortDir(1);
  }

  function setCondValue(key: CondKey, patch: Partial<{ on: boolean; value: number }>) {
    setCond((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }));
  }

  const sortMark = (key: keyof Stock) =>
    sortKey === key ? (sortDir === 1 ? " ↑" : " ↓") : "";

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />

      <main className="mx-auto max-w-6xl px-4 pb-10">
        {/* Data status */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-4 text-xs text-[var(--dim)]">
          <span>
            データ更新:{" "}
            <span className="tnum text-[var(--text)]">
              {fmtDateTime(query.data?.dataUpdatedAt ?? null)}
            </span>
          </span>
          <span>
            財務データ:{" "}
            <span className="tnum text-[var(--text)]">
              {fmtDateOnly(query.data?.financialAsOf ?? null)}時点
            </span>
          </span>
          <span>株価は約20分遅延（Yahoo Finance）</span>
          {query.data?.priceUpdatedCount != null &&
            query.data?.priceTotalCount != null && (
              <span>
                前回更新の株価取得: {query.data.priceUpdatedCount} /{" "}
                {query.data.priceTotalCount} 銘柄
              </span>
            )}
          <button
            type="button"
            onClick={() => refresh.mutate(true)}
            disabled={refresh.isPending}
            className="min-h-9 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-sm text-[var(--text)] disabled:opacity-50"
          >
            {refresh.isPending ? "取得中…" : "データを更新"}
          </button>
          {refresh.isPending && <span>最新データを取得しています…</span>}
          {refreshFailed && !refresh.isPending && (
            <span className="text-[var(--accent2)]">
              最新データの取得に失敗しました。前回のデータを表示しています
            </span>
          )}
        </div>

        {/* Hit counter */}
        <section className="pt-5" aria-label="該当件数">
          <p className="text-sm text-[var(--dim)]">
            TOPIX対象（東証プライム内国株式） 全
            <span className="tnum">{total.toLocaleString("ja-JP")}</span>
            件中
          </p>
          <p className="font-display leading-none">
            <span className="tnum text-6xl font-semibold text-[var(--accent2)]">
              {filtered.length.toLocaleString("ja-JP")}
            </span>
            <span className="ml-2 text-xl">件が該当</span>
          </p>
        </section>

        {/* Presets */}
        <section className="pt-5" aria-label="プリセット">
          <div className="flex flex-wrap items-center gap-2">
            {PRESETS.map((p) => (
              <button
                key={p.name}
                type="button"
                onClick={() => setCond(p.state)}
                aria-pressed={activePreset === p.name}
                className={`min-h-9 rounded-full border px-4 text-sm ${
                  activePreset === p.name
                    ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                    : "border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
                }`}
              >
                {p.name}
              </button>
            ))}
            <button
              type="button"
              onClick={resetAll}
              className="min-h-9 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-sm text-[var(--dim)]"
            >
              条件リセット
            </button>
          </div>
        </section>

        {/* Search & sector */}
        <section className="flex flex-col gap-2 pt-4 sm:flex-row" aria-label="検索と業種">
          <input
            type="search"
            aria-label="銘柄名・コードで検索"
            placeholder="銘柄名・コードで検索"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="min-h-11 flex-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 text-base"
          />
          <select
            aria-label="業種で絞り込み"
            value={sector}
            onChange={(e) => setSector(e.target.value)}
            className="min-h-11 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 text-base"
          >
            <option value="all">全業種</option>
            {sectors.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </section>

        {/* Conditions */}
        <section
          className="mt-4 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-2"
          aria-label="スクリーニング条件"
        >
          <h2 className="font-display pt-2 text-base font-semibold">
            スクリーニング条件
          </h2>
          {COND_DEFS.map((def) => {
            const st = cond[def.key];
            return (
              <div
                key={def.key}
                className="border-b border-[var(--border)] py-2 last:border-b-0"
              >
                <div className="flex items-center gap-2">
                  <label className="flex min-h-9 cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={st.on}
                      onChange={(e) =>
                        setCondValue(def.key, { on: e.target.checked })
                      }
                      aria-label={`${def.label}の条件を有効にする`}
                      className="h-5 w-5 accent-[var(--accent)]"
                    />
                    <span className="text-sm font-medium">{def.label}</span>
                  </label>
                  <span className="text-xs text-[var(--dim)]">
                    {def.op === "gte" ? "以上" : def.op === "gt" ? "超" : "以下"}
                  </span>
                  <div className="ml-auto flex items-center gap-1">
                    <input
                      type="number"
                      aria-label={`${def.label}のしきい値`}
                      value={Number.isFinite(st.value) ? st.value : ""}
                      step={def.step}
                      disabled={!st.on}
                      onChange={(e) =>
                        setCondValue(def.key, {
                          value: e.target.valueAsNumber,
                        })
                      }
                      className="tnum min-h-9 w-24 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 text-right text-sm disabled:opacity-40"
                    />
                    <span className="w-8 text-xs text-[var(--dim)]">
                      {def.unit}
                    </span>
                  </div>
                </div>
                <input
                  type="range"
                  aria-label={`${def.label}のスライダー`}
                  min={def.min}
                  max={def.max}
                  step={def.step}
                  value={Number.isFinite(st.value) ? st.value : def.defaultValue}
                  disabled={!st.on}
                  onChange={(e) =>
                    setCondValue(def.key, { value: e.target.valueAsNumber })
                  }
                  className="w-full accent-[var(--accent)] disabled:opacity-40"
                />
              </div>
            );
          })}
        </section>

        {/* Results */}
        <section className="pt-5" aria-label="銘柄一覧">
          {query.isPending ? (
            <p className="py-10 text-center text-sm text-[var(--dim)]">
              データを読み込んでいます…
            </p>
          ) : query.isError ? (
            <p className="py-10 text-center text-sm text-[var(--accent2)]">
              データの読み込みに失敗しました。時間をおいて開き直してください。
            </p>
          ) : total === 0 ? (
            <p className="py-10 text-center text-sm text-[var(--dim)]">
              データを準備中です。少し待ってから開き直してください。
            </p>
          ) : (
            <div className="overflow-x-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
              <table className="tnum w-full whitespace-nowrap text-sm">
                <thead>
                  <tr className="border-b border-[var(--border)] text-left text-xs text-[var(--dim)]">
                    <th className="sticky left-0 z-10 bg-[var(--surface)] px-2 py-2">
                      <button
                        type="button"
                        aria-label="コードでソート"
                        onClick={() => toggleSort("code")}
                        className="min-h-8 font-medium"
                      >
                        コード{sortMark("code")}
                      </button>
                    </th>
                    <th className="sticky left-16 z-10 min-w-36 bg-[var(--surface)] px-2 py-2">
                      <button
                        type="button"
                        aria-label="銘柄名でソート"
                        onClick={() => toggleSort("name")}
                        className="min-h-8 font-medium"
                      >
                        銘柄名{sortMark("name")}
                      </button>
                    </th>
                    <th className="px-2 py-2">
                      <button
                        type="button"
                        aria-label="業種でソート"
                        onClick={() => toggleSort("sector")}
                        className="min-h-8 font-medium"
                      >
                        業種{sortMark("sector")}
                      </button>
                    </th>
                    {COLUMNS.map((col) => (
                      <th key={col.key} className="px-2 py-2 text-right">
                        <button
                          type="button"
                          aria-label={`${col.label}でソート`}
                          onClick={() => toggleSort(col.key)}
                          className="min-h-8 font-medium"
                        >
                          {col.label}
                          {sortMark(col.key)}
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((s) => (
                    <tr
                      key={s.code}
                      onClick={() => setSelected(s)}
                      className="cursor-pointer border-b border-[var(--border)] last:border-b-0"
                    >
                      <td className="sticky left-0 z-10 bg-[var(--surface)] px-2 py-2">
                        {s.code}
                      </td>
                      <td className="sticky left-16 z-10 min-w-36 bg-[var(--surface)] px-2 py-2 font-medium">
                        {s.name}
                      </td>
                      <td className="px-2 py-2 text-[var(--dim)]">{s.sector}</td>
                      {COLUMNS.map((col) => {
                        const v = s[col.key] as number | null;
                        return (
                          <td
                            key={col.key}
                            className={`px-2 py-2 text-right ${
                              col.negRed && v != null && v < 0
                                ? "text-[var(--accent2)]"
                                : ""
                            }`}
                          >
                            {col.format(v)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                  {filtered.length === 0 && (
                    <tr>
                      <td
                        colSpan={COLUMNS.length + 3}
                        className="px-4 py-10 text-center text-[var(--dim)]"
                      >
                        条件に該当する銘柄がありません。しきい値を緩めてみてください。
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
          <p className="pt-2 text-xs text-[var(--dim)]">
            行をタップすると銘柄の詳細指標を表示します。
          </p>
        </section>

        <footer className="pt-6 text-xs leading-relaxed text-[var(--dim)]">
          <p>
            データ出典: Yahoo Finance（株価は約20分遅延）、銘柄一覧: JPX
            東証上場銘柄一覧。財務データ:{" "}
            {fmtDateOnly(query.data?.financialAsOf ?? null)}時点の取得値です。株価はこの画面を開いたタイミングで取得し直し、財務データも前日以前のものは開いたときに再取得します。
          </p>
          <p className="pt-1">
            本アプリは銘柄の絞り込みを支援するもので、投資助言ではありません。投資判断はご自身の責任で行ってください。
          </p>
        </footer>
      </main>

      {/* Detail dialog */}
      {selected && (
        <div
          className="fixed inset-0 z-20 flex items-end justify-center bg-black/50 sm:items-center"
          onClick={() => setSelected(null)}
        >
          <div
            role="dialog"
            aria-label={`${selected.name}の詳細`}
            className="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-t-2xl bg-[var(--surface)] p-5 sm:rounded-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="tnum text-xs text-[var(--dim)]">
                  {selected.code}・{selected.sector}
                </p>
                <h3 className="font-display pt-1 text-xl font-semibold">
                  {selected.name}
                </h3>
              </div>
              <button
                type="button"
                aria-label="詳細を閉じる"
                onClick={() => setSelected(null)}
                className="min-h-9 min-w-9 rounded-full border border-[var(--border)] text-base"
              >
                ×
              </button>
            </div>
            <dl className="tnum grid grid-cols-2 gap-x-4 pt-4">
              {DETAIL_FIELDS.map(({ label, col }) => {
                const v = selected[col.key] as number | null;
                return (
                  <div
                    key={label}
                    className="flex items-baseline justify-between gap-2 border-b border-[var(--border)] py-2"
                  >
                    <dt className="text-xs text-[var(--dim)]">{label}</dt>
                    <dd className="text-sm font-medium">{col.format(v)}</dd>
                  </div>
                );
              })}
            </dl>
          </div>
        </div>
      )}
    </div>
  );
}
