#!/usr/bin/env python3
"""財務指標の週次更新: yfinance で全銘柄の .info を逐次取得し、指標を差し替える。
対象銘柄（コード・銘柄名・業種）は既存の stocks.json を正とする。"""
import json, time, sys
from datetime import datetime, timezone, timedelta
import yfinance as yf

DATA = "docs/data/stocks.json"

def pct(x):
    return round(x * 100, 2) if isinstance(x, (int, float)) and x == x else None

def norm_yield(dy):
    if dy is None:
        return None
    if dy < 1:
        dy = round(dy * 100, 2)
    if dy > 15:
        dy = round(dy / 100, 2)
    return dy

def main():
    doc = json.load(open(DATA, encoding="utf-8"))
    ok, ng = 0, 0
    for s in doc["stocks"]:
        try:
            info = yf.Ticker(s["code"] + ".T").info
            price = info.get("currentPrice") or info.get("regularMarketPrice")
            if not info or not price:
                ng += 1
                continue
            mc = info.get("marketCap")
            pbr = info.get("priceToBook")
            dy = norm_yield(info.get("dividendYield"))
            s.update({
                "price": price,
                "marketCapOku": round(mc / 1e8) if mc else s.get("marketCapOku"),
                "shares": round(mc / price) if mc else s.get("shares"),
                "epsT": info.get("trailingEps"), "epsF": info.get("forwardEps"),
                "roe": pct(info.get("returnOnEquity")), "roa": pct(info.get("returnOnAssets")),
                "perF": round(info["forwardPE"], 2) if info.get("forwardPE") else None,
                "payout": pct(info.get("payoutRatio")),
                "epsGrowth": pct(info.get("earningsGrowth")), "revGrowth": pct(info.get("revenueGrowth")),
                "opMargin": pct(info.get("operatingMargins")), "debtToEquity": info.get("debtToEquity"),
                "divYield": dy,
                "bps": round(price / pbr, 2) if pbr and pbr > 0.01 else None,
                "dps": round(price * dy / 100, 2) if dy is not None else None,
            })
            s["per"] = round(price / s["epsT"], 2) if s.get("epsT") and s["epsT"] > 0 else None
            s["pbr"] = round(price / s["bps"], 3) if s.get("bps") else None
            ok += 1
        except Exception as e:
            ng += 1
            print(f"{s['code']}: {e}", file=sys.stderr)
        time.sleep(0.25)
    jst = timezone(timedelta(hours=9))
    today = datetime.now(jst).strftime("%Y-%m-%d")
    doc["asOf"] = today
    doc["updatedAt"] = today
    json.dump(doc, open(DATA, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    print(f"fundamentals updated: ok={ok} failed={ng}")

if __name__ == "__main__":
    main()
