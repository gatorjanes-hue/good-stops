"""Trim the Dept. of Energy AFDC station export to the columns the app uses.

Usage: python3 scripts/build_chargers.py <afdc_export.json> data/chargers.json
Source: https://developer.nlr.gov/api/alt-fuel-stations/v1.json
  ?fuel_type=ELEC&ev_charging_level=dc_fast&status=E&access=public&country=US&limit=all
"""
import json, sys, re

NET = {"ChargePoint Network": "ChargePoint", "eVgo Network": "EVgo", "Blink Network": "Blink",
       "RED_E": "Red E", "FORD_CHARGE": "Ford", "RIVIAN_ADVENTURE": "Rivian", "WALMART": "Walmart",
       "FCN": "Francis Energy", "BP_PULSE": "bp pulse", "MERCEDES_BENZ": "Mercedes-Benz",
       "SHELL_RECHARGE": "Shell Recharge", "APPLEGREEN": "Applegreen", "FPLEV": "FPL EVolution",
       "Non-Networked": "Independent", "CIRCLE_K": "Circle K", "PILOT": "Pilot", "LOVES": "Love's",
       "BUCEES": "Buc-ee's", "GM_ENERGY": "GM Energy", "7CHARGE": "7Charge", "EVCS": "EVCS",
       "IONNA": "Ionna", "FLO": "FLO"}

def nice_net(n):
    if not n: return "Independent"
    if n in NET: return NET[n]
    return n.replace("_", " ").title() if n.isupper() else n

src, out = sys.argv[1], sys.argv[2]
rows = []
for s in json.load(open(src))["fuel_stations"]:
    lat, lon = s.get("latitude"), s.get("longitude")
    if lat is None or lon is None: continue
    kw = {"TESLA": 0, "J1772COMBO": 0, "CHADEMO": 0}
    ports = {"TESLA": 0, "J1772COMBO": 0, "CHADEMO": 0}
    for u in s.get("ev_charging_units") or []:
        if u.get("charging_level") != "dc_fast": continue
        for c, v in (u.get("connectors") or {}).items():
            if c in kw and (v.get("port_count") or 0) > 0:
                ports[c] += v["port_count"]
                kw[c] = max(kw[c], int(v.get("power_kw") or 0))
    types = s.get("ev_connector_types") or []
    name = re.sub(r"\s*-\s*Tesla Supercharger$", "", s.get("station_name") or "").strip()
    rows.append([
        s["id"], name, nice_net(s.get("ev_network")),
        s.get("street_address") or "", s.get("city") or "", s.get("state") or "",
        round(lat, 5), round(lon, 5),
        s.get("ev_dc_fast_num") or 0,
        max(kw.values()),
        1 if "TESLA" in types else 0, 1 if "J1772COMBO" in types else 0, 1 if "CHADEMO" in types else 0,
        (s.get("facility_type") or "").lower(),
    ])
json.dump({"source": "U.S. Department of Energy, Alternative Fuels Data Center",
           "fields": ["id","name","network","street","city","state","lat","lon","ports","kw","nacs","ccs","chademo","facility"],
           "rows": rows}, open(out, "w"), separators=(",", ":"))
print(len(rows), "stations")
