#!/usr/bin/env python3
"""
Generador de proyecciones probabilísticas de cuenca en cascada (Norte -> Sur)
para las 13 estaciones de Paraguay del Monitor Hidrológico — Río Paraguay (DMH).

Usa únicamente la biblioteca estándar de Python 3 (sin dependencias externas).

Modelo:
- ARX acoplado paso a paso (1 día adelante) en cascada Norte -> Sur,
  calibrado con regresión Ridge sobre el 100 % del archivo histórico disponible
  en `data/historico/<estacion>.json` (1931–2026 según estación).
- Bandas empíricas del 80 % (percentiles P10 y P90 de residuos reales) y
  métricas de error medio absoluto (MAE global y en crecidas top 15 %) obtenidas
  mediante validación cruzada en 5 bloques temporales contiguos con buffer de
  ±15 días (cero fuga temporal).
- En ejecuciones diarias normales (`actualizar_dmh.py`), re-ajusta los pesos
  sobre el 100 % de los datos actualizados y recalcula las curvas +1..+10 días
  en ~2–3 segundos, reutilizando la calibración de bandas P10–P90 mientras tenga
  menos de 30 días de antigüedad (o se fuerce con `--recalibrar`).

Uso:
    python3 scripts/generar_proyecciones.py              # actualiza usando calibración vigente
    python3 scripts/generar_proyecciones.py --recalibrar # recalcula también la validación 5-fold
"""

from __future__ import annotations

import argparse
import datetime
import json
import math
import os
import sys
import time
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
HIST_DIR = DATA_DIR / "historico"
SUMMARY_PATH = DATA_DIR / "datos_rio_paraguay.json"
OUT_PATH = DATA_DIR / "proyecciones_cuenca.json"

# Las 13 estaciones oficiales de Paraguay ordenadas geográficamente Norte -> Sur
# (id, nombre, km_progresiva, predictores_aguas_arriba)
STATIONS: list[tuple[str, str, int, list[str]]] = [
    ("bahia_negra",    "Bahía Negra",      1277, []),
    ("fuerte_olimpo",  "Fuerte Olimpo",    1126, ["bahia_negra"]),
    ("isla_margarita", "Isla Margarita",    965, ["fuerte_olimpo", "bahia_negra"]),
    ("vallemi",        "Vallemí",           862, ["fuerte_olimpo", "bahia_negra"]),
    ("concepcion",     "Concepción",        701, ["vallemi", "fuerte_olimpo", "bahia_negra"]),
    ("antequera",      "Puerto Antequera",  618, ["concepcion", "vallemi"]),
    ("rosario",        "Rosario",           551, ["concepcion", "vallemi", "fuerte_olimpo"]),
    ("asuncion",       "Asunción",          390, ["rosario", "concepcion", "vallemi"]),
    ("ita_enramada",   "Itá Enramada",      380, ["asuncion", "rosario", "concepcion"]),
    ("villeta",        "Villeta",           353, ["asuncion", "rosario", "concepcion"]),
    ("alberdi",        "Alberdi",           230, ["villeta", "asuncion", "rosario"]),
    ("pilar",          "Pilar",             147, ["alberdi", "villeta", "asuncion"]),
    ("humaita",        "Humaitá",           110, ["pilar", "alberdi", "villeta"]),
]

HORIZONS = list(range(1, 11))
RIDGE_LAMBDA = 10.0
RECALIBRATE_AFTER_DAYS = 30
MAX_DAILY_STEP_M = 1.5

_SIN_CACHE: dict[int, float] = {}
_COS_CACHE: dict[int, float] = {}


def sc_of(ordinal: int) -> tuple[float, float]:
    s = _SIN_CACHE.get(ordinal)
    if s is None:
        doy = datetime.date.fromordinal(ordinal).timetuple().tm_yday
        ang = 2.0 * math.pi * doy / 365.25
        s = math.sin(ang)
        c = math.cos(ang)
        _SIN_CACHE[ordinal] = s
        _COS_CACHE[ordinal] = c
        return s, c
    return s, _COS_CACHE[ordinal]


def load_station_histories() -> tuple[dict[str, dict[int, float]], dict[str, dict], dict[str, list[list]]]:
    data: dict[str, dict[int, float]] = {}
    meta: dict[str, dict] = {}
    recent15: dict[str, list[list]] = {}

    summary_meta: dict[str, dict] = {}
    if SUMMARY_PATH.exists():
        with SUMMARY_PATH.open("r", encoding="utf-8") as f:
            sdb = json.load(f)
        for est in sdb.get("estaciones", []):
            summary_meta[est["id"]] = est

    for sid, name, km, _ in STATIONS:
        hpath = HIST_DIR / f"{sid}.json"
        if not hpath.exists():
            raise FileNotFoundError(f"Falta archivo histórico: {hpath}")
        with hpath.open("r", encoding="utf-8") as f:
            raw = json.load(f)

        mp: dict[int, float] = {}
        seq: list[list] = []
        max_v = -1e9
        max_f = ""
        for r in raw.get("series", []):
            if len(r) < 2 or r[1] is None:
                continue
            fv = float(r[1])
            o = datetime.date.fromisoformat(r[0]).toordinal()
            mp[o] = fv
            seq.append([r[0], round(fv, 2)])
            if fv > max_v:
                max_v = fv
                max_f = r[0]

        est_sum = summary_meta.get(sid, {})
        if est_sum.get("max_hist_m") is not None and float(est_sum["max_hist_m"]) >= max_v:
            max_v = float(est_sum["max_hist_m"])
            max_f = est_sum.get("max_hist_fecha") or max_f

        data[sid] = mp
        recent15[sid] = seq[-15:]
        meta[sid] = {
            "nombre": est_sum.get("nombre") or name,
            "km": int(est_sum.get("km") or km),
            "max_hist_m": round(max_v, 2),
            "max_hist_fecha": max_f,
        }
    return data, meta, recent15


def accum_gram_1(rows_x: list[list[float]], rows_y: list[float]) -> tuple[list[list[float]], list[float]]:
    p = len(rows_x[0])
    G = [[0.0] * p for _ in range(p)]
    b = [0.0] * p
    for x, yi in zip(rows_x, rows_y):
        for i in range(p):
            xi = x[i]
            if xi == 0.0:
                continue
            b[i] += xi * yi
            Gi = G[i]
            for j in range(i, p):
                Gi[j] += xi * x[j]
    for i in range(p):
        for j in range(i):
            G[i][j] = G[j][i]
    return G, b


def solve_ridge_1(G: list[list[float]], b: list[float], lam: float = RIDGE_LAMBDA) -> list[float]:
    p = len(G)
    M = [G[i][:] + [b[i]] for i in range(p)]
    for i in range(1, p):
        M[i][i] += lam
    for col in range(p):
        piv = max(range(col, p), key=lambda r: abs(M[r][col]))
        M[col], M[piv] = M[piv], M[col]
        diag = M[col][col]
        if abs(diag) < 1e-12:
            continue
        inv = 1.0 / diag
        Mc = M[col]
        for j in range(col, p + 1):
            Mc[j] *= inv
        for r in range(p):
            if r == col:
                continue
            f = M[r][col]
            if f == 0.0:
                continue
            Mr = M[r]
            for j in range(col, p + 1):
                Mr[j] -= f * Mc[j]
    return [M[i][p] for i in range(p)]


def sub_mat(A: list[list[float]], B: list[list[float]]) -> list[list[float]]:
    return [[a - b for a, b in zip(ra, rb)] for ra, rb in zip(A, B)]


def sub_vec(a: list[float], b: list[float]) -> list[float]:
    return [x - y for x, y in zip(a, b)]


def dot(w: list[float], x: list[float]) -> float:
    s = 0.0
    for wi, xi in zip(w, x):
        s += wi * xi
    return s


def pct(arr: list[float], p: float) -> float:
    if not arr:
        return 0.0
    a = sorted(arr)
    idx = (len(a) - 1) * p / 100.0
    lo = int(idx)
    hi = min(len(a) - 1, lo + 1)
    return a[lo] + (a[hi] - a[lo]) * (idx - lo)


def get_obs_tolerant(mp: dict[int, float], day: int, max_back: int = 4) -> float | None:
    """Devuelve el valor observado en `day` o, ante huecos cortos recientes, el último dato cercano."""
    v = mp.get(day)
    if v is not None:
        return v
    for back in range(1, max_back + 1):
        v = mp.get(day - back)
        if v is not None:
            return v
    return None


def feat_step1_real(sid: str, ups: list[str], o: int, data: dict[str, dict[int, float]]) -> list[float] | None:
    s = data[sid]
    v0 = s.get(o); v1 = s.get(o - 1); v2 = s.get(o - 2); v3 = s.get(o - 3); v5 = s.get(o - 5)
    if None in (v0, v1, v2, v3, v5):
        return None
    sa, ca = sc_of(o)
    row = [1.0, v0, v0 - v1, v1 - v2, v0 - v3, v0 - v5, sa, ca]
    for u in ups:
        su = data[u]
        up1 = su.get(o + 1); u0 = su.get(o); u1 = su.get(o - 1); u3 = su.get(o - 3); u5 = su.get(o - 5)
        if None in (up1, u0, u1, u3, u5):
            return None
        row.extend([up1, up1 - u0, u0 - u1, u0 - u3, u0 - u5])
    return row


def feat_step1_roll(
    sid: str,
    ups: list[str],
    base_ord: int,
    day: int,
    data: dict[str, dict[int, float]],
    pred_cache: dict[tuple[str, int], float],
    tolerant: bool = False,
) -> list[float] | None:
    def gv(st: str, d: int) -> float | None:
        if d <= base_ord:
            return get_obs_tolerant(data[st], d) if tolerant else data[st].get(d)
        return pred_cache.get((st, d))

    v0 = gv(sid, day); v1 = gv(sid, day - 1); v2 = gv(sid, day - 2); v3 = gv(sid, day - 3); v5 = gv(sid, day - 5)
    if None in (v0, v1, v2, v3, v5):
        return None
    sa, ca = sc_of(day)
    row = [1.0, v0, v0 - v1, v1 - v2, v0 - v3, v0 - v5, sa, ca]
    for u in ups:
        up1 = gv(u, day + 1); u0 = gv(u, day); u1 = gv(u, day - 1); u3 = gv(u, day - 3); u5 = gv(u, day - 5)
        if None in (up1, u0, u1, u3, u5):
            return None
        row.extend([up1, up1 - u0, u0 - u1, u0 - u3, u0 - u5])
    return row


def write_json_atomic(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    json_out = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        f.write(json_out)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def load_cached_calibration(today_iso: str) -> dict[str, dict] | None:
    if not OUT_PATH.exists():
        return None
    try:
        with OUT_PATH.open("r", encoding="utf-8") as f:
            prev = json.load(f)
        cal_date = prev.get("metadata", {}).get("calibrado_fecha")
        if not cal_date:
            return None
        age = (datetime.date.fromisoformat(today_iso) - datetime.date.fromisoformat(cal_date)).days
        if age < 0 or age >= RECALIBRATE_AFTER_DAYS:
            return None
        est_map = prev.get("estaciones", {})
        cal: dict[str, dict] = {}
        for sid, _, _, _ in STATIONS:
            item = est_map.get(sid)
            if not item or "q10" not in item or "q90" not in item or len(item["q10"]) != 10:
                return None
            cal[sid] = {
                "span": item["span"],
                "n_samples": item["n_samples"],
                "p85_m": item["p85_m"],
                "mae_cas": item["mae_cas"],
                "mae_lin": item["mae_lin"],
                "mae_cas_hi": item["mae_cas_hi"],
                "q10": item["q10"],
                "q90": item["q90"],
                "calibrado_fecha": cal_date,
            }
        return cal
    except Exception:
        return None


def compute_calibration_5fold(
    data: dict[str, dict[int, float]],
    step1_samples: dict[str, list[tuple[int, list[float], float]]],
    step1_gram_total: dict[str, tuple[list[list[float]], list[float]]],
    cal_date_iso: str,
) -> dict[str, dict]:
    ups_map = {sid: ups for sid, _, _, ups in STATIONS}
    ancestors: dict[str, set[str]] = {}
    for sid, _, _, ups in STATIONS:
        seen: set[str] = set()
        stack = list(ups)
        while stack:
            u = stack.pop()
            if u not in seen:
                seen.add(u)
                stack.extend(ups_map[u])
        ancestors[sid] = seen

    cal: dict[str, dict] = {}
    n_folds = 5
    for sid, name, _, _ in STATIONS:
        s = data[sid]
        anc = ancestors[sid] | {sid}
        chain = [st for st, _, _, _ in STATIONS if st in anc]
        eval_ords: list[int] = []
        for o in sorted(s.keys()):
            if any((o + h) not in s for h in HORIZONS):
                continue
            ok = True
            for a in anc:
                sa = data[a]
                if any((o - d) not in sa for d in (0, 1, 2, 3, 5)):
                    ok = False
                    break
            if ok:
                eval_ords.append(o)

        n = len(eval_ords)
        p85 = pct([s[o] for o in eval_ords], 85)
        start_yr = datetime.date.fromordinal(eval_ords[0]).year
        end_yr = datetime.date.fromordinal(eval_ords[-1]).year

        res_signed: dict[int, list[float]] = {h: [] for h in HORIZONS}
        abs_cas: dict[int, list[float]] = {h: [] for h in HORIZONS}
        abs_lin: dict[int, list[float]] = {h: [] for h in HORIZONS}
        abs_cas_hi: dict[int, list[float]] = {h: [] for h in HORIZONS}

        fold_sz = n // n_folds
        for fi in range(n_folds):
            i0 = fi * fold_sz
            i1 = n if fi == n_folds - 1 else (fi + 1) * fold_sz
            excl_lo = eval_ords[i0] - 15
            excl_hi = eval_ords[i1 - 1] + 15

            w_s1: dict[str, list[float]] = {}
            for st in chain:
                srows = step1_samples[st]
                sx_ex = [r[1] for r in srows if excl_lo <= r[0] <= excl_hi]
                sy_ex = [r[2] for r in srows if excl_lo <= r[0] <= excl_hi]
                Gt, bt = step1_gram_total[st]
                if sx_ex:
                    Ge, be = accum_gram_1(sx_ex, sy_ex)
                    w_s1[st] = solve_ridge_1(sub_mat(Gt, Ge), sub_vec(bt, be))
                else:
                    w_s1[st] = solve_ridge_1(Gt, bt)

            for o in eval_ords[i0:i1]:
                v0 = s[o]
                slope5 = (v0 - s[o - 5]) / 5.0
                is_hi = v0 >= p85
                pred_cache: dict[tuple[str, int], float] = {}
                for k in range(10):
                    day = o + k
                    for st in chain:
                        cur = data[st].get(day) if day <= o else pred_cache.get((st, day))
                        xs = feat_step1_roll(st, ups_map[st], o, day, data, pred_cache, tolerant=False)
                        if xs is None or cur is None:
                            pred_cache[(st, day + 1)] = cur if cur is not None else 0.0
                        else:
                            dy = max(-MAX_DAILY_STEP_M, min(MAX_DAILY_STEP_M, dot(w_s1[st], xs)))
                            pred_cache[(st, day + 1)] = cur + dy
                for h in HORIZONS:
                    y_true = s[o + h]
                    y_pred = pred_cache[(sid, o + h)]
                    y_lin = v0 + slope5 * h
                    err = y_true - y_pred
                    ec = abs(err) * 100.0
                    el = abs(y_true - y_lin) * 100.0
                    res_signed[h].append(err)
                    abs_cas[h].append(ec)
                    abs_lin[h].append(el)
                    if is_hi:
                        abs_cas_hi[h].append(ec)

        mae = lambda arr: round(sum(arr) / len(arr), 1)
        cal[sid] = {
            "span": f"{start_yr}–{end_yr}",
            "n_samples": n,
            "p85_m": round(p85, 2),
            "mae_cas": {str(h): mae(abs_cas[h]) for h in (5, 7, 10)},
            "mae_lin": {str(h): mae(abs_lin[h]) for h in (5, 7, 10)},
            "mae_cas_hi": {str(h): mae(abs_cas_hi[h]) for h in (5, 7, 10)},
            "q10": [round(pct(res_signed[h], 10), 4) for h in HORIZONS],
            "q90": [round(pct(res_signed[h], 90), 4) for h in HORIZONS],
            "calibrado_fecha": cal_date_iso,
        }
        print(
            f"  [calibración 5-fold] {name:17s} ({start_yr}–{end_yr}, N={n:5d}) "
            f"+7d MAE={cal[sid]['mae_cas']['7']} cm (crecidas {cal[sid]['mae_cas_hi']['7']} cm)",
            flush=True,
        )
    return cal


def actualizar_proyecciones(force_recalibrate: bool = False) -> bool:
    """
    Genera o actualiza `data/proyecciones_cuenca.json`.
    Devuelve True si el archivo cambió en disco, False si ya estaba idéntico.
    """
    t0 = time.time()
    data, meta, recent15 = load_station_histories()

    # Fecha base = última fecha disponible entre las estaciones de Paraguay
    base_ord = max(max(mp.keys()) for mp in data.values() if mp)
    base_iso = datetime.date.fromordinal(base_ord).isoformat()

    # 1) Entrenar modelos step-1 sobre el 100 % de la historia disponible
    step1_samples: dict[str, list[tuple[int, list[float], float]]] = {}
    step1_gram_total: dict[str, tuple[list[list[float]], list[float]]] = {}
    w_s1_full: dict[str, list[float]] = {}

    for sid, _, _, ups in STATIONS:
        s = data[sid]
        rows: list[tuple[int, list[float], float]] = []
        for o in sorted(s.keys()):
            vp1 = s.get(o + 1)
            if vp1 is None:
                continue
            x = feat_step1_real(sid, ups, o, data)
            if x is None:
                continue
            rows.append((o, x, vp1 - s[o]))
        step1_samples[sid] = rows
        Gt, bt = accum_gram_1([r[1] for r in rows], [r[2] for r in rows])
        step1_gram_total[sid] = (Gt, bt)
        w_s1_full[sid] = solve_ridge_1(Gt, bt)

    # 2) Calibración 5-fold de bandas P10-P90 (reutilizada si tiene < 30 días)
    cal = None if force_recalibrate else load_cached_calibration(base_iso)
    if cal is None:
        print("Recalibrando bandas P10–P90 en 5 folds sobre el 100 % del archivo histórico...", flush=True)
        cal = compute_calibration_5fold(data, step1_samples, step1_gram_total, base_iso)
        cal_date = base_iso
    else:
        cal_date = next(iter(cal.values()))["calibrado_fecha"]

    # 3) Proyección en cascada Norte -> Sur desde base_ord hacia +1..+10d
    pred_today: dict[tuple[str, int], float] = {}
    for k in range(10):
        day = base_ord + k
        for sid, _, _, ups in STATIONS:
            cur = get_obs_tolerant(data[sid], day) if day <= base_ord else pred_today.get((sid, day))
            xs = feat_step1_roll(sid, ups, base_ord, day, data, pred_today, tolerant=True)
            if xs is None or cur is None:
                pred_today[(sid, day + 1)] = cur if cur is not None else 0.0
            else:
                dy = max(-MAX_DAILY_STEP_M, min(MAX_DAILY_STEP_M, dot(w_s1_full[sid], xs)))
                pred_today[(sid, day + 1)] = cur + dy

    km_map = {sid: meta[sid]["km"] for sid, _, _, _ in STATIONS}
    name_map = {sid: meta[sid]["nombre"] for sid, _, _, _ in STATIONS}

    estaciones_out: dict[str, dict] = {}
    for sid, _, _, ups in STATIONS:
        s = data[sid]
        c = cal[sid]
        v_now = get_obs_tolerant(s, base_ord)
        v_5 = get_obs_tolerant(s, base_ord - 5)
        slope5 = ((v_now - v_5) / 5.0) if (v_now is not None and v_5 is not None) else 0.0

        cascada = []
        lineal = []
        for idx, h in enumerate(HORIZONS):
            iso = datetime.date.fromordinal(base_ord + h).isoformat()
            yhat = pred_today[(sid, base_ord + h)]
            q10 = c["q10"][idx]
            q90 = c["q90"][idx]
            cascada.append([iso, round(yhat, 2), round(yhat + q10, 2), round(yhat + q90, 2)])
            lineal.append([iso, round((v_now or 0.0) + slope5 * h, 2)])

        if ups:
            up_names = [f"{name_map[u]} (+{km_map[u] - km_map[sid]} km)" for u in ups]
        else:
            up_names = [f"Serie propia {c['span']} (estación cabecera PY)"]

        estaciones_out[sid] = {
            "id": sid,
            "nombre": name_map[sid],
            "km": km_map[sid],
            "up_names": up_names,
            "max_hist_m": meta[sid]["max_hist_m"],
            "max_hist_fecha": meta[sid]["max_hist_fecha"],
            "span": c["span"],
            "n_samples": c["n_samples"],
            "p85_m": c["p85_m"],
            "mae_cas": c["mae_cas"],
            "mae_lin": c["mae_lin"],
            "mae_cas_hi": c["mae_cas_hi"],
            "q10": c["q10"],
            "q90": c["q90"],
            "series": recent15[sid],
            "cuenca": cascada,
            "lineal": lineal,
        }

    payload = {
        "metadata": {
            "modelo": "Cascada ARX Norte -> Sur (Ridge)",
            "fecha_base": base_iso,
            "calibrado_fecha": cal_date,
            "horizontes_dias": [5, 7, 10],
            "banda": "P10–P90 (80 % empírica fuera de muestra)",
            "orden_estaciones": [sid for sid, _, _, _ in STATIONS],
            "nota": "No incluye pronóstico de lluvias futuras ni maniobras en represas externas.",
        },
        "estaciones": estaciones_out,
    }

    if OUT_PATH.exists():
        try:
            with OUT_PATH.open("r", encoding="utf-8") as f:
                prev = json.load(f)
            if prev == payload:
                print(f"Proyecciones sin cambios (base {base_iso}).", flush=True)
                return False
        except Exception:
            pass

    write_json_atomic(OUT_PATH, payload)
    print(
        f"OK: proyecciones en cascada guardadas en {OUT_PATH.relative_to(BASE_DIR)} "
        f"(base {base_iso}, calibración {cal_date}, {time.time() - t0:.1f}s).",
        flush=True,
    )
    return True


def main() -> int:
    ap = argparse.ArgumentParser(description="Genera proyecciones en cascada del Río Paraguay.")
    ap.add_argument("--recalibrar", action="store_true", help="Fuerza recalibración 5-fold completa.")
    args = ap.parse_args()
    actualizar_proyecciones(force_recalibrate=args.recalibrar)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
