#!/usr/bin/env python3
"""株価の日次更新: Yahoo Finance spark から全銘柄の最新株価を取得し、
保存済みの EPS/BPS/DPS/発行済株式数から PER・PBR・配当利回り・時価総額を再計算する。"""
import json, time, sys
import urllib.request

DATA = "docs/data/stocks.json"
BATCH = 20

def fetch_prices(symbols):
    url = "https://query1.finance.yahoo.com/v7/finance/spark?symbols=" + ",".join(symbols) + "&range=1d&interval=1d"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        data = json.load(r)
    out = {}
    for item in data.get("spark", {}).get("result", []):
        try:
            meta = item["response"][0]["meta"]
            out[item["symbol"]] = meta["regularMarketPrice"]
        except Exception:
            pass
    return out

def main():
    doc = json.load(open(DATA, encoding="utf-8"))
    stocks = doc["stocks"]
    prices = {}
    syms = [s["code"] + ".T" for s in stocks]
    for i in range(0, len(syms), BATCH):
        try:
            prices.update(fetch_prices(syms[i:i + BATCH]))
        except Exception as e:
            print(f"batch {i}: {e}", file=sys.stderr)
        time.sleep(0.2)
    updated = 0
    for s in stocks:
        p = prices.get(s["code"] + ".T")
        if not p:
            continue
        s["price"] = p
        updated += 1
        s["per"] = round(p / s["epsT"], 2) if s.get("epsT") and s["epsT"] > 0 else None
        s["pbr"] = round(p / s["bps"], 3) if s.get("bps") else None
        s["divYield"] = round(s["dps"] / p * 100, 2) if s.get("dps") is not None else None
        if s.get("shares"):
            s["marketCapOku"] = round(s["shares"] * p / 1e8)
    from datetime import datetime, timezone, timedelta
    jst = timezone(timedelta(hours=9))
    doc["updatedAt"] = datetime.now(jst).strftime("%Y-%m-%d")
    json.dump(doc, open(DATA, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    print(f"prices updated: {updated}/{len(stocks)}")

if __name__ == "__main__":
    main()
