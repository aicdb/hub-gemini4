#!/usr/bin/env python3
"""Pre-calculate and iteratively optimize block hierarchy layouts & cubic-Bézier splines.

Pure Python stdlib (no third-party dependencies). Runs during `hubkit.py build` and writes
`_site/data/hierarchy.json` so the frontend renders optimized spline rivers in O(1).

Optimization goals (iterated jointly over multiple passes):
  1. Minimize total wire length L (exact arc length integrated along all drawn spline curves)
  2. Minimize sharpness S = B + 15 * K_max (integrated bending energy ∫ κ(s)² ds + peak curvature)
  3. Minimize crossings while enforcing 0 box collisions and strictly downward flow (y' > 0)

Degrees of freedom exploited across iterations:
  - Free intra-tier block reordering (exhaustive small-row search + multi-start any-pair swaps,
    single-block relocations, and 2-opt sweeps)
  - Legal intra-tier row moves & cross-row swaps when a tier spans multiple rows (preserving
    strictly downward edges row(user) < row(provider) and stage width bounds)
  - Foundation slab ordering
  - Continuous horizontal box placement within each row (constrained isotonic projection +
    direct coordinate descent against true spline length & sharpness)
  - Multi-tier gutter selection & continuous pass-through X coordinates
  - Out-port ordering / cluster centering and provider in-port placement
  - Cubic-Bézier spine shape (1-cubic vs 2-cubic), inflection bias u, tangent handles, and
    tributary merge-junction (sJoin, d1, d2) coordinate descent
"""
from __future__ import annotations

import concurrent.futures as cf
import json
import math
import os
import random
import re
import time
from pathlib import Path

STAGES = ("pre", "partial", "full")
EXPANDED_GROUPS = frozenset({"Aux blocks"})
MERGED_GROUPS = {
    "aux-dco_vco": "DCOs & VCOs",
    "aux-ro": "DCOs & VCOs",
    "cml-cells": "DCOs & VCOs",
}
MERGED_GROUP_LEAD = {
    "DCOs & VCOs": "aux-dco_vco",
}
DEMOTE_TO_MODULE = frozenset({"g:SerDes Cores", "serdes-core-rx", "serdes-core-tx"})


def is_demoted_module(k: str) -> bool:
    return k in DEMOTE_TO_MODULE or k.startswith("serdes-core-")


def node_group_of(c: dict | None) -> str | None:
    if not c:
        return None
    cid = c.get("id")
    if cid in MERGED_GROUPS:
        return MERGED_GROUPS[cid]
    g = c.get("group")
    return None if (not g or g in EXPANDED_GROUPS) else g

# Target desktop wide-mode geometry constants (80%-scaled boxes & text + tightened line spacing;
# fits 1440px viewport with 0 horizontal scroll!)
WIDE_MODE = {
    "wide": True,
    "gut": 144,
    "padL": 12,
    "padR": 12,
    "nodeH": 48.0,
    "subLh": 10.5,
    "nameLhAdd": 1.4,
    "nameFs": 10.8,
    "subFs": 8.8,
    "metaFs": 8.4,
    "slabNameFs": 14.0,
    "slabSubFs": 11.5,
    "minW": 77,
    "maxW": 154,
    "stack": 6.0,
    "gapMin": 26,
    "gapMax": 132,
    "pitch": 11.5,
    "depth": 7,
    "r": 7.2,
}
TARGET_AVAIL = 1332  # 1440px desktop viewport minus vertical scrollbar, #main padding, and panel chrome

# Objective weights balancing wire length (px), smoothness (bending energy + peak curvature), crossings, and trace separation
W_SHARP = 1100.0
W_CROSS = 38.0
DEFAULT_SEP_WEIGHT = 4.0
DEFAULT_SEP_TARGET = 12.0  # desired edge-to-edge clearance (px) between parallel distinct-provider ribbons
W_SEP = DEFAULT_SEP_WEIGHT
KMAX_WEIGHT = 15.0
K_SOFT = 0.055  # soft peak-curvature threshold (~18.2px radius); steeper barrier penalizes any sharp spine or T-joint


def curve_peak_pen(mk: float) -> float:
    """Steep per-curve peak curvature barrier above K_SOFT so no single spine or T-joint
    is sacrificed to shave wire length or squeeze trace separation."""
    if mk <= K_SOFT:
        return 0.0
    ex = mk - K_SOFT
    return 450000.0 * ex * ex + 6000000.0 * ex * ex * ex


def resolve_sep_params(sep_weight: float | None = None, sep_target: float | None = None) -> tuple[float, float]:
    """Resolve (sep_weight, sep_target) from explicit args -> env vars -> module defaults."""
    if sep_weight is None:
        env_w = os.environ.get("HIER_SEP_WEIGHT")
        sep_weight = float(env_w) if env_w not in (None, "") else DEFAULT_SEP_WEIGHT
    if sep_target is None:
        env_t = os.environ.get("HIER_SEP_TARGET")
        sep_target = float(env_t) if env_t not in (None, "") else DEFAULT_SEP_TARGET
    return max(0.0, float(sep_weight)), max(2.0, float(sep_target))


# ----------------------------------------------------------------------------- hashing & text metrics
def sig_hash(sig: str) -> str:
    """Deterministic dual 32-bit FNV-1a hash (identical to hierSigKey in web/assets/app.js)."""
    b = sig.encode("utf-8")
    h1 = 0x811C9DC5
    h2 = 0x050C5D1F
    for c in b:
        h1 = ((h1 ^ c) * 0x01000193) & 0xFFFFFFFF
        h2 = ((h2 ^ (c + 17)) * 0x01000193) & 0xFFFFFFFF
    return f"{h1:08x}{h2:08x}"


def f1(v: float) -> str:
    """Compact 1-decimal coordinate string (strips trailing .0)."""
    s = f"{v:.1f}"
    if s == "-0.0":
        return "0"
    return s[:-2] if s.endswith(".0") else s


# Approximate sans-serif (Inter / system-ui) glyph advance factors relative to font size
_NARROW = set("ilI1|!.,;:'`· ")
_SEMI_NARROW = set("fjrt()-/\\[]")
_WIDE = set("MWmw@#%&")
_SEMI_WIDE = set("ABCDEFGHKLNOPQRSTUVXYZΔΣΩ")


def text_width(s: str, px: float, wt: int = 400, ls_em: float = 0.0) -> float:
    """Conservative pure-Python estimate of rendered sans-serif (Inter / system-ui) text width in px."""
    if not s:
        return 0.0
    st = str(s)
    tot = 0.0
    for ch in st:
        if ch in _NARROW:
            tot += 0.31
        elif ch in _SEMI_NARROW:
            tot += 0.40
        elif ch in _WIDE:
            tot += 0.86
        elif ch in _SEMI_WIDE:
            tot += 0.67
        elif "0" <= ch <= "9":
            tot += 0.59
        elif ord(ch) > 127:
            tot += 0.66
        else:
            tot += 0.56
    wt_f = 1.06 if wt >= 600 else (1.02 if wt >= 500 else 1.0)
    ls = max(0, len(st) - 1) * px * ls_em if ls_em else 0.0
    return tot * px * wt_f + ls


def wrap_lines(s: str, px: float, wt: int, max_w: float, max_lines: int = 2) -> list[str]:
    words = [w for w in str(s).split() if w]
    if not words:
        return [""]
    out: list[str] = []
    cur = ""
    for w in words:
        t = f"{cur} {w}" if cur else w
        if not cur or text_width(t, px, wt) <= max_w:
            cur = t
        else:
            out.append(cur)
            cur = w
    if cur:
        out.append(cur)
    if len(out) > max_lines:
        out[max_lines - 1 :] = [" ".join(out[max_lines - 1 :])]
    return out


# ----------------------------------------------------------------------------- catalog filtering (mirrors app.js)
def stage_order(stage: str, fb: bool) -> list[int]:
    idx = STAGES.index(stage)
    ord_ = list(range(idx, len(STAGES)))
    if fb:
        ord_.extend(range(idx - 1, -1, -1))
    return ord_


def resolve_mask(mask: int, robust_mask: int, ver_mask: int, stage: str, fb: bool):
    ord_ = stage_order(stage, fb)
    for k, i in enumerate(ord_):
        if not (mask & (1 << i)):
            continue
        for j in ord_[k:]:
            if ver_mask & (1 << j):
                return (i, bool(robust_mask & (1 << j)))
        return (i, False)
    return None


def abbr_tech(s: str) -> str:
    return str(s).replace("GF180MCU-D", "GF180-D").replace("SkyWater SKY130", "SKY130")


def tech_short(cat: dict, t: str) -> str:
    lbl = (cat.get("technologies") or {}).get(t, t)
    return abbr_tech(re.sub(r"\s*\([^)]*\)\s*", "", str(lbl)))


def fmt_date_us(s: str | None) -> str:
    if not s:
        return ""
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", str(s))
    return f"{m.group(2)}/{m.group(3)}/{m.group(1)}" if m else ""


def extract_subgraph(cat: dict, tech: str = "", stage: str = "full", fb: bool = True, ver: str = ""):
    """Build the exact visible node/edge/foundation graph for a global filter combination."""
    comps = cat.get("components") or []
    by_id = {c["id"]: c for c in comps}
    all_techs = list((cat.get("technologies") or {}).keys())
    tech_set = set(all_techs)

    def node_key(cid: str) -> str:
        g = node_group_of(by_id.get(cid))
        return f"g:{g}" if g else cid

    shown_by_id: dict[str, list] = {}
    for c in comps:
        kept = []
        for r in c.get("rows") or []:
            rt, _rv, _, mask, phys, rob = r[:6]
            vm = r[6] if len(r) > 6 else mask
            if tech_set and rt and rt not in tech_set:
                continue
            if tech and rt != tech:
                continue
            if ver == "clean" and not phys:
                continue
            res = resolve_mask(mask, rob, vm, stage, fb)
            if res is None:
                continue
            if ver == "robust" and not res[1]:
                continue
            kept.append(r)
        shown_by_id[c["id"]] = kept

    nodes: dict[str, dict] = {}
    for i, c in enumerate(comps):
        if not shown_by_id[c["id"]]:
            continue
        k = node_key(c["id"])
        g = node_group_of(c)
        if k not in nodes:
            nodes[k] = {
                "key": k,
                "kind": "c",
                "label": g or c["name"],
                "group": g,
                "ids": [],
                "ord": i,
            }
        nodes[k]["ids"].append(c["id"])
    if not nodes:
        return None

    for n in nodes.values():
        lead = MERGED_GROUP_LEAD.get(n["group"])
        if lead and lead in n["ids"]:
            n["ids"].remove(lead)
            n["ids"].insert(0, lead)
        rows = [r for cid in n["ids"] for r in shown_by_id[cid]]
        n["count"] = len(rows)
        by_t = {t: 0 for t in all_techs}
        for r in rows:
            if r[0] in by_t:
                by_t[r[0]] += 1
        n["byTech"] = by_t
        sub_pairs = [(f"{tech_short(cat, t)}:", f"{by_t[t]:,}")
                     for t in all_techs if by_t[t] > 0]
        if not sub_pairs and n["count"]:
            sub_pairs = [("", f"{n['count']:,}")]
        n["subPairs"] = sub_pairs
        n["nSubLines"] = len(sub_pairs)
        c0 = by_id[n["ids"][0]]
        sha = str(c0.get("commit") or "")[:7] if c0.get("commit") and c0.get("commit") != "missing" else ""
        dt = fmt_date_us(c0.get("commit_date") or c0.get("generated"))
        n["metaText"] = " · ".join(x for x in (sha, dt) if x)

    ce_set: set[tuple[str, str]] = set()
    for g in cat.get("graph") or []:
        a, b = node_key(g["from"]), node_key(g["to"])
        if a == b or a not in nodes or b not in nodes:
            continue
        if not shown_by_id.get(g["from"]) or not shown_by_id.get(g["to"]):
            continue
        ce_set.add((a, b))

    # Longest downward chain level (same cycle removal as app.js)
    lvl: dict[str, int] = {}

    def level(k: str, seen: set[str] | None = None) -> int:
        if k in lvl:
            return lvl[k]
        seen = set() if seen is None else set(seen)
        if k in seen:
            return 0
        seen.add(k)
        ds = [b for a, b in ce_set if a == k]
        v = 1 + max((level(x, seen) for x in ds), default=-1) if ds else 0
        lvl[k] = v
        return v

    for k in sorted(nodes):
        level(k)
    ce = sorted((a, b) for a, b in ce_set if lvl[a] > lvl[b])

    foundations: list[dict] = []
    fe_set: set[tuple[str, str]] = set()
    for i, f in enumerate(cat.get("foundations") or []):
        if not f or not f.get("id"):
            continue
        fk = f"f:{f['id']}"
        used_ids: set[str] = set()
        for u in f.get("users") or []:
            ucomp = u.get("component")
            ids = [ucomp] if ucomp in by_id else [c["id"] for c in comps if c.get("source") == ucomp]
            for cid in ids:
                if shown_by_id.get(cid) and node_key(cid) in nodes:
                    used_ids.add(cid)
                    fe_set.add((node_key(cid), fk))
        if used_ids:
            designs = sum(len(shown_by_id[cid]) for cid in used_ids)
            desc = str(f.get("title") or "").split(" — ")[0]
            cnt = ("5 Libraries" if f["id"] == "stdcell"
                   else f"{len(used_ids):,} {'generator' if len(used_ids) == 1 else 'generators'} · "
                        f"{designs:,} {'design' if designs == 1 else 'designs'}")
            who = ""
            if 0 < len(used_ids) <= 3:
                nms = [by_id[cid]["name"] for cid in sorted(used_ids)]
                who = "used by " + (f"{nms[0]} and {nms[1]}" if len(nms) == 2 else ", ".join(nms))
            foundations.append({
                "key": fk,
                "kind": "f",
                "label": f.get("name") or f["id"],
                "desc": desc,
                "cnt": cnt,
                "who": who,
                "ord": i,
            })

    fe = sorted(fe_set)
    # Canonical signature (identical format to app.js)
    n_sig = ",".join(f"{k}:{nodes[k]['nSubLines']}" for k in sorted(nodes))
    ce_sig = ",".join(f"{a}>{b}" for a, b in ce)
    fe_sig = ",".join(f"{a}>{b}" for a, b in fe)
    sig = f"N={n_sig}|CE={ce_sig}|FE={fe_sig}"
    key = sig_hash(sig)

    return {
        "key": key,
        "sig": sig,
        "nodes": nodes,
        "ce": ce,
        "fe": fe,
        "foundations": foundations,
        "lvl": lvl,
    }


# ----------------------------------------------------------------------------- Bézier geometry & metrics
def cubic_eval(c, t: float):
    p0, p1, p2, p3 = c
    mt = 1.0 - t
    mt2 = mt * mt
    t2 = t * t
    x = mt2 * mt * p0[0] + 3.0 * mt2 * t * p1[0] + 3.0 * mt * t2 * p2[0] + t2 * t * p3[0]
    y = mt2 * mt * p0[1] + 3.0 * mt2 * t * p1[1] + 3.0 * mt * t2 * p2[1] + t2 * t * p3[1]
    dx = 3.0 * mt2 * (p1[0] - p0[0]) + 6.0 * mt * t * (p2[0] - p1[0]) + 3.0 * t2 * (p3[0] - p2[0])
    dy = 3.0 * mt2 * (p1[1] - p0[1]) + 6.0 * mt * t * (p2[1] - p1[1]) + 3.0 * t2 * (p3[1] - p2[1])
    ddx = 6.0 * mt * (p2[0] - 2.0 * p1[0] + p0[0]) + 6.0 * t * (p3[0] - 2.0 * p2[0] + p1[0])
    ddy = 6.0 * mt * (p2[1] - 2.0 * p1[1] + p0[1]) + 6.0 * t * (p3[1] - 2.0 * p2[1] + p1[1])
    return x, y, dx, dy, ddx, ddy


def split_cubic(c, t: float):
    p0, p1, p2, p3 = c
    lp = lambda a, b: (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
    a, b, d = lp(p0, p1), lp(p1, p2), lp(p2, p3)
    e, f = lp(a, b), lp(b, d)
    g = lp(e, f)
    return (p0, a, e, g), (g, f, d, p3)


def eval_spline(cubics, s: float):
    n = len(cubics)
    scaled = max(0.0, min(float(n), s * n))
    idx = min(n - 1, int(scaled))
    t = scaled - idx
    return cubic_eval(cubics[idx], t)


def tail_spline(cubics, s: float):
    n = len(cubics)
    if s >= 1.0 - 1e-4:
        return []
    if s <= 1e-4:
        return list(cubics)
    scaled = s * n
    idx = min(n - 1, int(scaled))
    t = scaled - idx
    _, right = split_cubic(cubics[idx], t)
    return [right] + list(cubics[idx + 1 :])


def eval_spline_xy(cubics, s: float) -> tuple[float, float]:
    n = len(cubics)
    scaled = s * n
    if scaled <= 0.0:
        p0 = cubics[0][0]
        return p0[0], p0[1]
    if scaled >= n:
        p3 = cubics[-1][3]
        return p3[0], p3[1]
    idx = int(scaled)
    t = scaled - idx
    p0, p1, p2, p3 = cubics[idx]
    mt = 1.0 - t
    mt2 = mt * mt
    t2 = t * t
    w0 = mt2 * mt
    w1 = 3.0 * mt2 * t
    w2 = 3.0 * mt * t2
    w3 = t2 * t
    return (w0 * p0[0] + w1 * p1[0] + w2 * p2[0] + w3 * p3[0],
            w0 * p0[1] + w1 * p1[1] + w2 * p2[1] + w3 * p3[1])


def find_spine_join(cubics, target_x: float, min_y: float, d: int) -> float:
    lo, hi = 0.0, 1.0
    for _ in range(9):
        mid = 0.5 * (lo + hi)
        x, y = eval_spline_xy(cubics, mid)
        if (x - target_x) * d >= 0.0 and y >= min_y:
            hi = mid
        else:
            lo = mid
    return hi


def cubic_curve_metrics(cubics, samples: int = 16) -> tuple[float, float, float, float]:
    """Return (arc_length, bending_energy, max_curvature, min_dy) over a sequence of cubics.
    Includes exact analytical curvature at t=0 and t=1 so endpoint kinks are never missed."""
    tot_len = 0.0
    tot_bend = 0.0
    max_k = 0.0
    min_dy = 1e9
    inv_s = 1.0 / samples
    sqrt = math.sqrt
    for p0, p1, p2, p3 in cubics:
        p0x, p0y = p0
        p1x, p1y = p1
        p2x, p2y = p2
        p3x, p3y = p3
        ax = p1x - p0x
        ay = p1y - p0y
        bx = p2x - p1x
        by = p2y - p1y
        cx = p3x - p2x
        cy = p3y - p2y
        # Exact analytical endpoint derivatives & curvatures at t=0 and t=1
        if 3.0 * ay < min_dy:
            min_dy = 3.0 * ay
        if 3.0 * cy < min_dy:
            min_dy = 3.0 * cy
        a2 = ax * ax + ay * ay
        if a2 > 1e-8:
            k0 = (2.0 * abs(ax * by - ay * bx)) / (3.0 * a2 * sqrt(a2))
            if k0 > max_k:
                max_k = k0
        c2 = cx * cx + cy * cy
        if c2 > 1e-8:
            k1 = (2.0 * abs(bx * cy - by * cx)) / (3.0 * c2 * sqrt(c2))
            if k1 > max_k:
                max_k = k1
        dd0x = 6.0 * (bx - ax)
        dd0y = 6.0 * (by - ay)
        dd1x = 6.0 * (cx - bx)
        dd1y = 6.0 * (cy - by)
        for i in range(samples):
            t = (i + 0.5) * inv_s
            mt = 1.0 - t
            mt2 = mt * mt
            t2 = t * t
            dx = 3.0 * mt2 * ax + 6.0 * mt * t * bx + 3.0 * t2 * cx
            dy = 3.0 * mt2 * ay + 6.0 * mt * t * by + 3.0 * t2 * cy
            if dy < min_dy:
                min_dy = dy
            spd2 = dx * dx + dy * dy
            if spd2 > 1e-10:
                spd = sqrt(spd2)
                ddx = mt * dd0x + t * dd1x
                ddy = mt * dd0y + t * dd1y
                k = abs(dx * ddy - dy * ddx) / (spd2 * spd)
                ds = spd * inv_s
                tot_len += ds
                tot_bend += (k * k) * ds
                if k > max_k:
                    max_k = k
    return tot_len, tot_bend, max_k, min_dy


# ----------------------------------------------------------------------------- Trace-to-trace separation & telemetry
def _build_poly_segs(pts):
    """Precompute polyline segments from sampled curve points for exact point-to-segment distance."""
    segs = []
    hypot = math.hypot
    for k in range(len(pts) - 1):
        x0, y0, tx0, ty0, r0, _ = pts[k]
        x1, y1, tx1, ty1, r1, _ = pts[k + 1]
        vx = x1 - x0
        vy = y1 - y0
        l2 = vx * vx + vy * vy
        if l2 > 1e-8:
            inv_l2 = 1.0 / l2
            inv_l = math.sqrt(inv_l2)
            stx, sty = vx * inv_l, vy * inv_l
        else:
            inv_l2 = 0.0
            stx, sty = 0.5 * (tx0 + tx1), 0.5 * (ty0 + ty1)
            sl = hypot(stx, sty) or 1.0
            stx /= sl
            sty /= sl
        rm = 0.5 * (r0 + r1)
        sxlo = x0 if x0 <= x1 else x1
        sxhi = x1 if x0 <= x1 else x0
        sylo = y0 if y0 <= y1 else y1
        syhi = y1 if y0 <= y1 else y0
        segs.append((x0, y0, vx, vy, inv_l2, stx, sty, rm, sxlo, sylo, sxhi, syhi))
    return segs


def sample_cubics_sep(cubics, hw0: float, hw1: float, arc_len: float, n_pts: int = 7):
    """Sample a cubic spline into (xlo, ylo, xhi, yhi, max_hw, pts, segs) for continuous
    point-to-polyline edge-to-edge trace separation (zero sample-staggering blind spots)."""
    n_c = len(cubics)
    pts = []
    xlo = 1e9
    ylo = 1e9
    xhi = -1e9
    yhi = -1e9
    ds = max(4.0, arc_len / max(1, n_pts))
    s_lo = 0.06
    s_span = 0.88
    inv_m = 1.0 / max(1, n_pts - 1)
    hypot = math.hypot
    for k in range(n_pts):
        s = s_lo + s_span * (k * inv_m) if n_pts > 1 else 0.5
        scaled = s * n_c
        idx = n_c - 1 if scaled >= n_c else int(scaled)
        t = scaled - idx
        p0, p1, p2, p3 = cubics[idx]
        mt = 1.0 - t
        mt2 = mt * mt
        t2 = t * t
        x = mt2 * mt * p0[0] + 3.0 * mt2 * t * p1[0] + 3.0 * mt * t2 * p2[0] + t2 * t * p3[0]
        y = mt2 * mt * p0[1] + 3.0 * mt2 * t * p1[1] + 3.0 * mt * t2 * p2[1] + t2 * t * p3[1]
        dx = 3.0 * mt2 * (p1[0] - p0[0]) + 6.0 * mt * t * (p2[0] - p1[0]) + 3.0 * t2 * (p3[0] - p2[0])
        dy = 3.0 * mt2 * (p1[1] - p0[1]) + 6.0 * mt * t * (p2[1] - p1[1]) + 3.0 * t2 * (p3[1] - p2[1])
        spd = hypot(dx, dy)
        if spd > 1e-6:
            tx, ty = dx / spd, dy / spd
        else:
            tx, ty = 0.0, 1.0
        hw = hw0 + (hw1 - hw0) * s
        if x < xlo:
            xlo = x
        if x > xhi:
            xhi = x
        if y < ylo:
            ylo = y
        if y > yhi:
            yhi = y
        pts.append((x, y, tx, ty, hw, ds))
    return (xlo, ylo, xhi, yhi, hw0 if hw0 >= hw1 else hw1, pts, _build_poly_segs(pts))


def sample_vert_sep(x: float, y0: float, y1: float, hw0: float, hw1: float, n_pts: int = 5):
    """Sample a vertical trace segment into (xlo, ylo, xhi, yhi, max_hw, pts, segs)."""
    dy = max(0.0, y1 - y0)
    ds = max(4.0, dy / max(1, n_pts))
    pts = []
    inv_m = 1.0 / max(1, n_pts - 1)
    for k in range(n_pts):
        f = (0.06 + 0.88 * (k * inv_m)) if n_pts > 1 else 0.5
        y = y0 + f * dy
        hw = hw0 + (hw1 - hw0) * f
        pts.append((x, y, 0.0, 1.0, hw, ds))
    return (x, y0, x, y1, hw0 if hw0 >= hw1 else hw1, pts, _build_poly_segs(pts))


def _dir_poly_sep_pen(pts_a, segs_b, target: float, inv_t: float) -> float:
    """One-directional arc-length-weighted point-to-polyline separation penalty from A to B."""
    sqrt = math.sqrt
    pen = 0.0
    for x1, y1, tx1, ty1, r1, ds1 in pts_a:
        worst = 0.0
        for sx0, sy0, vx, vy, inv_l2, stx, sty, r2, sxlo, sylo, sxhi, syhi in segs_b:
            rmax = target + r1 + r2
            if x1 < sxlo - rmax or x1 > sxhi + rmax or y1 < sylo - rmax or y1 > syhi + rmax:
                continue
            dot = tx1 * stx + ty1 * sty
            cos2 = dot * dot
            if cos2 <= 0.20:
                continue
            if inv_l2 > 0.0:
                u = ((x1 - sx0) * vx + (y1 - sy0) * vy) * inv_l2
                if u <= 0.0:
                    dx = x1 - sx0
                    dy = y1 - sy0
                elif u >= 1.0:
                    dx = x1 - (sx0 + vx)
                    dy = y1 - (sy0 + vy)
                else:
                    dx = x1 - (sx0 + u * vx)
                    dy = y1 - (sy0 + u * vy)
            else:
                dx = x1 - sx0
                dy = y1 - sy0
            d2 = dx * dx + dy * dy
            if d2 >= rmax * rmax:
                continue
            align = (cos2 - 0.20) * 1.25
            clear = sqrt(d2) - (r1 + r2)
            deficit = target - clear
            val = (deficit * deficit) * inv_t
            if clear < 2.0:
                ov = 2.0 - clear
                val += 2.2 * ov * ov
            wval = align * val
            if wval > worst:
                worst = wval
        if worst > 0.0:
            pen += (ds1 * 0.05) * worst
    return pen


def pair_seg_sep_pen(seg_a, seg_b, target: float) -> float:
    """Symmetric parallelism-weighted continuous point-to-polyline edge-to-edge separation penalty
    between two trace segments belonging to distinct providers. Steep crossings (> ~63 deg,
    cos^2 <= 0.20) incur 0 penalty."""
    xlo_a, ylo_a, xhi_a, yhi_a, mhw_a, pts_a, psegs_a = seg_a
    xlo_b, ylo_b, xhi_b, yhi_b, mhw_b, pts_b, psegs_b = seg_b
    reach = target + mhw_a + mhw_b
    if xhi_a + reach < xlo_b or xhi_b + reach < xlo_a or yhi_a + reach < ylo_b or yhi_b + reach < ylo_a:
        return 0.0
    inv_t = 1.0 / (target if target > 4.0 else 4.0)
    return 0.5 * (
        _dir_poly_sep_pen(pts_a, psegs_b, target, inv_t)
        + _dir_poly_sep_pen(pts_b, psegs_a, target, inv_t)
    )


def eval_trace_separation(gap_traces: list[list[tuple[str, tuple]]],
                          row_gutters: list[list[tuple[str, float, float, float]]],
                          target: float,
                          compute_telemetry: bool = False) -> tuple[float, dict | None]:
    """Compute global parallelism-weighted edge-to-edge trace separation penalty across all
    gaps (spines, tributaries, verticals) and vertical pass-through gutters, plus optional
    clear-distance telemetry (min_clear, p10_clear, mean_clear, crowded_pct)."""
    sep_pen = 0.0
    inv_t = 1.0 / (target if target > 4.0 else 4.0)

    # 1. Inter-tier & intra-tier gap curves (sort by xlo for O(1) sweep-line early exit)
    for t_segs in gap_traces:
        n_s = len(t_segs)
        if n_s < 2:
            continue
        ordered = sorted(t_segs, key=lambda item: item[1][0])
        for i in range(n_s):
            pk1, seg1 = ordered[i]
            xhi1 = seg1[2] + target + seg1[4] + 3.0
            for j in range(i + 1, n_s):
                pk2, seg2 = ordered[j]
                if seg2[0] > xhi1:
                    break
                if pk1 == pk2:
                    continue
                sep_pen += pair_seg_sep_pen(seg1, seg2, target)

    # 2. Vertical pass-through gutter corridors (strictly parallel, cos^2 = 1.0)
    for g_runs in row_gutters:
        n_g = len(g_runs)
        for i in range(n_g):
            pk1, x1, r1, h1 = g_runs[i]
            for j in range(i + 1, n_g):
                pk2, x2, r2, h2 = g_runs[j]
                if pk1 == pk2:
                    continue
                clear = abs(x1 - x2) - (r1 + r2)
                if clear < target:
                    deficit = target - clear
                    val = (deficit * deficit) * inv_t
                    if clear < 2.0:
                        ov = 2.0 - clear
                        val += 2.2 * ov * ov
                    sep_pen += (min(h1, h2) * 0.05) * val

    if not compute_telemetry:
        return sep_pen, None

    # Detailed continuous point-to-polyline edge-to-edge parallel clearance telemetry (cos^2 >= 0.7225, angle <= ~32 deg)
    sqrt = math.sqrt
    clears: list[float] = []
    for t_segs in gap_traces:
        n_s = len(t_segs)
        if n_s < 2:
            continue
        for i in range(n_s):
            pk1, seg1 = t_segs[i]
            pts1 = seg1[5]
            for x1, y1, tx1, ty1, r1, _ in pts1:
                best_c = 1e9
                for j in range(n_s):
                    if j == i:
                        continue
                    pk2, seg2 = t_segs[j]
                    if pk2 == pk1:
                        continue
                    xlo2, ylo2, xhi2, yhi2, mhw2, _, psegs2 = seg2
                    if best_c < 1e8:
                        dx_b = (xlo2 - x1) if x1 < xlo2 else ((x1 - xhi2) if x1 > xhi2 else 0.0)
                        dy_b = (ylo2 - y1) if y1 < ylo2 else ((y1 - yhi2) if y1 > yhi2 else 0.0)
                        if dx_b - r1 - mhw2 >= best_c or dy_b - r1 - mhw2 >= best_c:
                            continue
                    for sx0, sy0, vx, vy, inv_l2, stx, sty, r2, sxlo, sylo, sxhi, syhi in psegs2:
                        dot = tx1 * stx + ty1 * sty
                        if dot * dot < 0.7225:
                            continue
                        if inv_l2 > 0.0:
                            u = ((x1 - sx0) * vx + (y1 - sy0) * vy) * inv_l2
                            if u <= 0.0:
                                dx = x1 - sx0
                                dy = y1 - sy0
                            elif u >= 1.0:
                                dx = x1 - (sx0 + vx)
                                dy = y1 - (sy0 + vy)
                            else:
                                dx = x1 - (sx0 + u * vx)
                                dy = y1 - (sy0 + u * vy)
                        else:
                            dx = x1 - sx0
                            dy = y1 - sy0
                        c = sqrt(dx * dx + dy * dy) - (r1 + r2)
                        if c < best_c:
                            best_c = c
                if best_c < 1e8:
                    clears.append(best_c)

    # Include pass-through gutter parallel runs at matching ~20px spatial density
    for g_runs in row_gutters:
        n_g = len(g_runs)
        if n_g < 2:
            continue
        for i in range(n_g):
            pk1, x1, r1, h1 = g_runs[i]
            best_c = 1e9
            for j in range(n_g):
                if j == i:
                    continue
                pk2, x2, r2, _ = g_runs[j]
                if pk2 == pk1:
                    continue
                c = abs(x1 - x2) - (r1 + r2)
                if c < best_c:
                    best_c = c
            if best_c < 1e8:
                reps = max(2, int(round(h1 / 20.0)))
                clears.extend([best_c] * reps)

    if clears:
        clears.sort()
        nc = len(clears)
        min_c = clears[0]
        p10_c = clears[min(nc - 1, int(0.10 * nc))]
        mean_c = sum(clears) / nc
        crowded_pct = 100.0 * sum(1 for c in clears if c < target) / nc
        crowded_10_pct = 100.0 * sum(1 for c in clears if c < 10.0) / nc
    else:
        min_c = p10_c = mean_c = 99.9
        crowded_pct = crowded_10_pct = 0.0

    telem = {
        "sep_pen": round(sep_pen, 2),
        "min_clear": round(min_c, 2),
        "p10_clear": round(p10_c, 2),
        "mean_clear": round(mean_c, 2),
        "crowded_pct": round(crowded_pct, 1),
        "crowded_10_pct": round(crowded_10_pct, 1),
        "sep_samples": len(clears),
    }
    return sep_pen, telem


def sw_of(cnt: int, is_f: bool) -> float:
    if is_f:
        return min(4.6, 1.05 + 0.72 * math.sqrt(max(0, cnt - 1)))
    return min(5.0, 1.3 + 1.08 * math.sqrt(max(0, cnt - 1)))


def smoothstep(e0: float, e1: float, x: float) -> float:
    if e1 <= e0:
        return 1.0 if x >= e1 else 0.0
    t = max(0.0, min(1.0, (x - e0) / (e1 - e0)))
    return t * t * (3.0 - 2.0 * t)


def make_spine_baseline(x0: float, y0: float, x1: float, y1: float, u: float,
                        y_clear: float, converge: bool = False):
    """Exact baseline makeSpine from commit 2df7b8c (used for Iteration 0 measurement)."""
    dx = x1 - x0
    adx = abs(dx)
    dy = y1 - y0
    if dy <= 0.5:
        return [((x0, y0), (x0, y0), (x1, y1), (x1, y1))]
    pad = min(13.0, dy * 0.28)
    ym = max(min(y1 - pad, max(y_clear + 4.0, y0 + pad)), min(y1 - pad, y0 + u * dy))
    if adx < 28.0:
        y1c = max(y_clear, y0 + (ym - y0) * 0.85)
        y2c = y1 - (y1 - ym) * (0.55 if converge else 0.85)
        return [((x0, y0), (x0, y1c), (x1, y2c), (x1, y1))]
    d = 1.0 if dx >= 0 else -1.0
    xm = 0.5 * (x0 + x1)
    half_x = 0.5 * adx
    top_drop = max(4.0, ym - y0)
    bot_drop = max(4.0, y1 - ym)
    y1c = max(y_clear, y0 + top_drop * 0.70)
    y2c = y1 - bot_drop * (0.50 if converge else 0.70)
    turn1 = min(half_x * 0.48, max(13.0, (y1c - y0) * 1.4))
    turn2 = min(half_x * 0.48, max(12.0, (y1 - y2c) * (1.15 if converge else 1.4)))
    tx1 = half_x - turn1
    tx2 = half_x - turn2
    slope = (dy * 0.42) / max(adx, 1.0)
    ty1 = min((ym - y1c) * 0.8 + 3.0, top_drop * 0.46, tx1 * slope)
    ty2 = min(bot_drop * 0.46, tx2 * (ty1 / tx1)) if tx1 > 1e-4 else ty1
    ty1_adj = tx1 * (ty2 / tx2) if tx2 > 1e-4 else ty1
    return [
        ((x0, y0), (x0, y1c), (xm - d * tx1, ym - ty1_adj), (xm, ym)),
        ((xm, ym), (xm + d * tx2, ym + ty2), (x1, y2c), (x1, y1)),
    ]


def make_wide_shallow_spine(x0: float, y0: float, x1: float, y1: float, y_clear: float,
                            u: float, aspect: float = 1.0):
    """Smooth C1 3-cubic rounded-elbow glide for wide horizontal sweeps across compact vertical gaps.
    Uses near-circular quarter-arc elbows (k ≈ 1/R) joined by a gentle strictly-downward glide."""
    dx = x1 - x0
    adx = abs(dx)
    dy = y1 - y0
    if dy <= 0.5:
        return [((x0, y0), (x0, y0), (x1, y1), (x1, y1))]
    d = 1.0 if dx >= 0 else -1.0
    pad = min(14.0, dy * 0.28)
    ym_lo = max(y_clear + 2.0, y0 + pad)
    ym_hi = y1 - pad
    ym = max(ym_lo, min(ym_hi, y0 + u * dy)) if ym_lo <= ym_hi else 0.5 * (y0 + y1)
    top_d = max(4.0, ym - y0)
    bot_d = max(4.0, y1 - ym)
    ry1 = min(top_d * 0.92, max(4.0, top_d - 1.0))
    ry2 = min(bot_d * 0.92, max(4.0, bot_d - 1.0))
    # Guarantee clearance below y_clear on segment 0
    k = 0.55228475
    p0_1_y = max(y_clear, y0 + ry1 * k)
    if y0 + ry1 < p0_1_y + 1.2:
        ry1 = min(dy - ry2 - 0.8, p0_1_y - y0 + 1.2)
    rx1 = min(adx * 0.36, max(4.0, ry1 * aspect))
    rx2 = min(adx * 0.36, max(4.0, ry2 * aspect))
    xa, ya = x0 + d * rx1, y0 + ry1
    xb, yb = x1 - d * rx2, y1 - ry2
    if yb <= ya + 0.4:
        mid_y = 0.5 * (ya + yb)
        ya = mid_y - 0.25
        yb = mid_y + 0.25
    gx = max(1.0, abs(xb - xa))
    gy = max(0.5, yb - ya)
    m = gy / gx
    h1x = rx1 * k
    h1y = min(ry1 * 0.35, h1x * m)
    h2x = rx2 * k
    h2y = min(ry2 * 0.35, h2x * m)
    seg0 = ((x0, y0), (x0, min(ya - 0.5, p0_1_y)), (xa - d * h1x, ya - h1y), (xa, ya))
    seg1 = ((xa, ya),
            (xa + (xb - xa) / 3.0, ya + (yb - ya) / 3.0),
            (xa + 2.0 * (xb - xa) / 3.0, ya + 2.0 * (yb - ya) / 3.0),
            (xb, yb))
    seg2 = ((xb, yb), (xb + d * h2x, yb + h2y), (x1, max(yb + 0.5, y1 - ry2 * k)), (x1, y1))
    return [seg0, seg1, seg2]


def make_spine_param(x0: float, y0: float, x1: float, y1: float, y_clear: float,
                     u: float, a1: float, a2: float, t1_f: float, t2_f: float, slope_f: float,
                     one_cubic: bool | int = False):
    """Parameterized smooth C1 vertical-in / vertical-out spline (1-cubic, 2-cubic, or 3-cubic glide).
    For 2-cubic sweeps, horizontal elbow turns scale with vertical leg heights (d1, d2) rather than
    half_x, preventing endpoint curvature spikes on wide spans, and inflection xm shifts gently with u."""
    dx = x1 - x0
    adx = abs(dx)
    dy = y1 - y0
    if dy <= 0.5:
        return [((x0, y0), (x0, y0), (x1, y1), (x1, y1))]
    if one_cubic == 2 and adx > max(36.0, dy * 2.2):
        return make_wide_shallow_spine(x0, y0, x1, y1, y_clear, u, aspect=t1_f)
    if one_cubic is True or one_cubic == 1 or adx < 18.0:
        h1 = max(y_clear - y0, dy * a1)
        h2 = dy * a2
        # Keep strictly downward: dy - h1 - h2 > -0.75*sqrt(h1*h2)
        cap = dy * 0.92
        h1 = min(cap, max(2.0, h1))
        h2 = min(cap, max(2.0, h2))
        if h1 + h2 > dy * 1.65:
            sc = (dy * 1.65) / (h1 + h2)
            h1 *= sc
            h2 *= sc
        return [((x0, y0), (x0, y0 + h1), (x1, y1 - h2), (x1, y1))]

    d = 1.0 if dx >= 0 else -1.0
    pad = min(22.0, dy * 0.26)
    ym_lo = max(y_clear + 4.0, y0 + pad)
    ym_hi = y1 - pad
    ym = max(ym_lo, min(ym_hi, y0 + u * dy)) if ym_lo <= ym_hi else 0.5 * (y0 + y1)
    top_d = max(4.0, ym - y0)
    bot_d = max(4.0, y1 - ym)
    u_eff = (ym - y0) / dy
    x_frac = max(0.32, min(0.68, 0.5 + 0.40 * (u_eff - 0.5)))
    xm = x0 + dx * x_frac
    span1 = abs(xm - x0)
    span2 = abs(x1 - xm)

    y1c = max(y_clear, y0 + a1 * top_d)
    y2c = y1 - a2 * bot_d
    d1 = max(2.0, y1c - y0)
    d2 = max(2.0, y1 - y2c)

    # Size elbow horizontal turns proportionally to vertical legs so wide spans never kink at box ports
    turn1 = min(span1 * 0.62, max(6.0, d1 * t1_f))
    turn2 = min(span2 * 0.62, max(6.0, d2 * t2_f))
    tx1 = max(2.0, span1 - turn1)
    tx2 = max(2.0, span2 - turn2)
    sl = slope_f * (dy / max(adx, 1.0))
    # Ensure p2.y <= ym and p2.y >= y0 + 0.35*top_d (avoid sharp upward hook!)
    ty1_max = min(top_d * 0.72, max(1.0, ym - y0 - 2.0))
    ty2_max = min(bot_d * 0.72, max(1.0, y1 - ym - 2.0))
    r = min(sl, ty1_max / tx1, ty2_max / tx2)
    r = max(r, 0.01)
    ty1 = tx1 * r
    ty2 = tx2 * r
    return [
        ((x0, y0), (x0, y1c), (xm - d * tx1, ym - ty1), (xm, ym)),
        ((xm, ym), (xm + d * tx2, ym + ty2), (x1, y2c), (x1, y1)),
    ]


def make_trib_cubic(x0: float, y0: float, jx: float, jy: float, ux: float, uy: float,
                    y_clear: float, d1_f: float = 0.76, d2_f: float = 0.54):
    """Smooth cubic leaving (x0,y0) vertically and arriving strictly tangent to (ux,uy) at (jx,jy).
    Uses generous handle bounds so asymmetric (dx, dy) T-joints stay sweeping with low peak curvature."""
    dx = jx - x0
    dy = jy - y0
    dist = math.hypot(dx, dy)
    if dist < 0.5 or dy <= 0.5:
        return ((x0, y0), (x0, y0), (jx, jy), (jx, jy))
    d1 = max(y_clear - y0, min(dy * 0.94, max(dy * d1_f, dist * 0.22)))
    d1 = min(d1, dy * 0.94)
    d2 = min(dist * d2_f, (dy * 0.92) / max(0.18, uy))
    if abs(ux) > 1e-4:
        d2 = min(d2, (abs(dx) * 0.94) / abs(ux))
    if uy > 1e-4:
        d2 = min(d2, (dy * 0.92) / uy)
    d2 = max(2.0, d2)
    return ((x0, y0), (x0, y0 + d1), (jx - d2 * ux, jy - d2 * uy), (jx, jy))


def ribbon_from_cubics(cubics, half_w_at, segs_per: int = 6) -> str:
    """Convert cubics + smooth half-width h(s) to a closed C1 Hermite filled SVG ribbon path."""
    n = len(cubics)
    if not n:
        return ""
    eps = 1e-3

    def sample(ci: int, t: float):
        s = (ci + t) / n
        x, y, dx, dy, ddx, ddy = cubic_eval(cubics[ci], t)
        ln = math.hypot(dx, dy) or 1e-6
        ux, uy = dx / ln, dy / ln
        nx, ny = uy, -ux
        adot = ddx * ux + ddy * uy
        dux = (ddx - adot * ux) / ln
        duy = (ddy - adot * uy) / ln
        dnx, dny = duy, -dux
        h = half_w_at(s)
        s1, s0 = min(1.0, s + eps), max(0.0, s - eps)
        dhds = (half_w_at(s1) - half_w_at(s0)) / ((s1 - s0) or 1.0)
        dhdt = dhds / n
        rx, ry = x + h * nx, y + h * ny
        lx, ly = x - h * nx, y - h * ny

        def clamp_tan(tx: float, ty: float):
            fwd = tx * ux + ty * uy
            lat = tx * nx + ty * ny
            mf = max(fwd, ln * 0.28)
            return mf * ux + lat * nx, mf * uy + lat * ny

        rdx, rdy = clamp_tan(dx + dhdt * nx + h * dnx, dy + dhdt * ny + h * dny)
        ldx, ldy = clamp_tan(dx - dhdt * nx - h * dnx, dy - dhdt * ny - h * dny)
        return rx, ry, rdx, rdy, lx, ly, ldx, ldy

    r_segs = []
    l_segs = []
    dt = 1.0 / segs_per
    f = dt / 3.0
    for ci in range(n):
        pts = [sample(ci, k * dt) for k in range(segs_per + 1)]
        for k in range(segs_per):
            a = pts[k]
            b = pts[k + 1]
            r_segs.append(((a[0], a[1]), (a[0] + a[2] * f, a[1] + a[3] * f),
                           (b[0] - b[2] * f, b[1] - b[3] * f), (b[0], b[1])))
            l_segs.append(((b[4], b[5]), (b[4] - b[6] * f, b[5] - b[7] * f),
                           (a[4] + a[6] * f, a[5] + a[7] * f), (a[4], a[5])))
    l_segs.reverse()
    parts = [f"M{f1(r_segs[0][0][0])},{f1(r_segs[0][0][1])}"]
    for _, c1, c2, p3 in r_segs:
        parts.append(f"C{f1(c1[0])},{f1(c1[1])} {f1(c2[0])},{f1(c2[1])} {f1(p3[0])},{f1(p3[1])}")
    parts.append(f"L{f1(l_segs[0][0][0])},{f1(l_segs[0][0][1])}")
    for _, c1, c2, p3 in l_segs:
        parts.append(f"C{f1(c1[0])},{f1(c1[1])} {f1(c2[0])},{f1(c2[1])} {f1(p3[0])},{f1(p3[1])}")
    parts.append("Z")
    return " ".join(parts)


def v_ribbon(x: float, y1: float, y2: float, w1: float, w2: float) -> str:
    if y2 - y1 < 0.15:
        return ""
    h1, h2 = 0.5 * w1, 0.5 * w2
    if abs(h1 - h2) < 0.05:
        return f"M{f1(x-h1)},{f1(y1)} L{f1(x-h1)},{f1(y2)} L{f1(x+h1)},{f1(y2)} L{f1(x+h1)},{f1(y1)} Z"
    yc = 0.5 * (y1 + y2)
    return (f"M{f1(x-h1)},{f1(y1)} C{f1(x-h1)},{f1(yc)} {f1(x-h2)},{f1(yc)} {f1(x-h2)},{f1(y2)} "
            f"L{f1(x+h2)},{f1(y2)} C{f1(x+h2)},{f1(yc)} {f1(x+h1)},{f1(yc)} {f1(x+h1)},{f1(y1)} Z")


def cubics_to_d(cubics) -> str:
    if not cubics:
        return ""
    parts = [f"M{f1(cubics[0][0][0])},{f1(cubics[0][0][1])}"]
    for _, c1, c2, p3 in cubics:
        parts.append(f"C{f1(c1[0])},{f1(c1[1])} {f1(c2[0])},{f1(c2[1])} {f1(p3[0])},{f1(p3[1])}")
    return " ".join(parts)


# ----------------------------------------------------------------------------- track crossing solver
def _hier_span(s: dict) -> dict:
    all_x = s["ups"] + s["downs"]
    s["lo"] = min(all_x)
    s["hi"] = max(all_x)
    s["u"] = sum(s["ups"]) / len(s["ups"])
    s["d"] = sum(s["downs"]) / len(s["downs"])
    return s


def _hier_near(a: dict, b: dict, m: float) -> bool:
    return a["lo"] < b["hi"] + m and b["lo"] < a["hi"] + m


def _hier_run_cost(a: dict, b: dict) -> int:
    if not _hier_near(a, b, 2.0):
        return 0
    c = 0
    for x in b["ups"]:
        if a["lo"] + 0.5 < x < a["hi"] - 0.5:
            c += 2 if b["src"].get(x) in a["from"] else 1
    for x in a["downs"]:
        if b["lo"] + 0.5 < x < b["hi"] - 0.5:
            c += 2 if a["dst"].get(x) in b["to"] else 1
        for y in b["ups"]:
            if abs(x - y) < 10.0:
                c += 3
    return c


def solve_gap_tracks(segs: list[dict], fast: bool = False) -> tuple[int, int]:
    """Order horizontal runs in one inter-tier gap for minimal crossings, then pack local tracks.
    Precomputes pairwise crossing & overlap matrices for O(1) inner-loop lookups."""
    for s in segs:
        _hier_span(s)
        s["lv"] = None
    moving = [s for s in segs if s["hi"] - s["lo"] > 0.5]
    n_m = len(moving)
    if not n_m:
        return 0, 0

    # Precompute M x M crossing cost and 24px-overlap adjacency once per gap
    cm = [[0] * n_m for _ in range(n_m)]
    near24 = [[False] * n_m for _ in range(n_m)]
    for i in range(n_m):
        si = moving[i]
        cm_i = cm[i]
        n24_i = near24[i]
        for j in range(n_m):
            if i == j:
                continue
            sj = moving[j]
            cm_i[j] = _hier_run_cost(si, sj)
            if si["lo"] < sj["hi"] + 24.0 and sj["lo"] < si["hi"] + 24.0:
                n24_i[j] = True

    def total_idx(o: list[int]) -> int:
        c = 0
        for i in range(n_m):
            row_c = cm[o[i]]
            for j in range(i + 1, n_m):
                c += row_c[o[j]]
        return c

    max_it = 12 if fast else 30

    def improve_idx(ord_: list[int]) -> list[int]:
        ord_ = list(ord_)
        for _ in range(max_it):
            moved = False
            for i in range(n_m):
                s = ord_[i]
                rest = ord_[:i] + ord_[i + 1 :]
                cm_s = cm[s]
                c = 0
                for r in rest:
                    c += cm_s[r]
                cur = c
                best_p = 0
                best_c = c
                for p in range(1, n_m):
                    r = rest[p - 1]
                    c += cm[r][s] - cm_s[r]
                    if p == i:
                        cur = c
                    if c < best_c:
                        best_c = c
                        best_p = p
                if best_c < cur:
                    rest.insert(best_p, s)
                    ord_ = rest
                    moved = True
            if not moved:
                break
        return ord_

    def pack_idx(o: list[int]) -> tuple[int, list[int]]:
        lvs = [0] * n_m
        mx = 0
        for i in range(n_m):
            oi = o[i]
            n24_oi = near24[oi]
            lv = 0
            for j in range(i):
                if n24_oi[o[j]] and lvs[j] + 1 > lv:
                    lv = lvs[j] + 1
            lvs[i] = lv
            if lv > mx:
                mx = lv
        return 1 + mx, lvs

    idxs = list(range(n_m))
    starts = [
        sorted(idxs, key=lambda k: (-moving[k]["u"] if moving[k]["d"] > moving[k]["u"] else moving[k]["u"] - 1e6)),
        sorted(idxs, key=lambda k: moving[k]["u"]),
        sorted(idxs, key=lambda k: moving[k]["d"]),
    ]
    if not fast:
        starts.append(sorted(idxs, key=lambda k: -moving[k]["u"]))
        starts.append(sorted(idxs, key=lambda k: moving[k]["hi"] - moving[k]["lo"]))
        rng = random.Random(7)
        starts.append(sorted(idxs, key=lambda k: -moving[k]["d"]))
        for _ in range(4):
            sh = list(idxs)
            rng.shuffle(sh)
            starts.append(sh)

    best_ord = idxs
    best_sc = 10**18
    for st in starts:
        o = improve_idx(st)
        nl_o, _ = pack_idx(o)
        sc = total_idx(o) * 100 + nl_o
        if sc < best_sc:
            best_sc = sc
            best_ord = o

    nl, best_lvs = pack_idx(best_ord)
    cross = total_idx(best_ord)
    for pos, oi in enumerate(best_ord):
        moving[oi]["lv"] = best_lvs[pos]

    # Straight links crossing moving runs
    for s in segs:
        if s["hi"] - s["lo"] <= 0.5:
            x0 = s["ups"][0]
            src_x0 = s["src"].get(x0)
            for r in moving:
                if r["lo"] + 0.5 < x0 < r["hi"] - 0.5:
                    cross += 2 if src_x0 in r["from"] else 1

    # Compute local track count per overlap component so uncrowded splines stay gentle near u=0.5
    seen = [False] * n_m
    for i in range(n_m):
        if seen[i]:
            continue
        comp = []
        stack = [i]
        seen[i] = True
        while stack:
            u = stack.pop()
            comp.append(u)
            n24_u = near24[u]
            for v in range(n_m):
                if not seen[v] and n24_u[v]:
                    seen[v] = True
                    stack.append(v)
        lvs_set = sorted({moving[u]["lv"] for u in comp})
        rank = {lv: r for r, lv in enumerate(lvs_set)}
        n_loc = len(lvs_set)
        for u in comp:
            moving[u]["local_lv"] = rank[moving[u]["lv"]]
            moving[u]["local_nl"] = n_loc
    return nl, cross


# ----------------------------------------------------------------------------- constrained 1D projection (PAV)
def project_row_x(targets: list[float], weights: list[float], widths: list[float],
                  min_gaps: list[float], sx0: float, sx1: float) -> list[float]:
    """Minimize sum_i w_i * (x_i - t_i)^2 s.t. sx0 <= x_0, x_{i+1} >= x_i + widths[i] + min_gaps[i],
    x_{n-1} + widths[n-1] <= sx1 using exact Pool Adjacent Violators (isotonic regression)."""
    n = len(targets)
    if n == 0:
        return []
    # Transform to y_i = x_i - offset_i where offset_i = sum_{j<i} (widths[j] + min_gaps[j])
    offsets = [0.0] * n
    for i in range(1, n):
        offsets[i] = offsets[i - 1] + widths[i - 1] + min_gaps[i - 1]
    lo = sx0
    hi = sx1 - widths[-1] - offsets[-1]
    if hi < lo:
        # Tight fit: distribute evenly
        total_w = sum(widths)
        rem = max(0.0, (sx1 - sx0) - total_w)
        g = rem / (n - 1) if n > 1 else 0.0
        xs = []
        cur = sx0
        for w in widths:
            xs.append(cur)
            cur += w + g
        return xs

    # PAV blocks: [sum_wy, sum_w, start_i, end_i]
    blocks: list[list[float]] = []
    for i in range(n):
        yi = targets[i] - offsets[i]
        wi = max(1e-3, weights[i])
        blocks.append([wi * yi, wi, i, i])
        while len(blocks) >= 2 and (blocks[-2][0] / blocks[-2][1]) > (blocks[-1][0] / blocks[-1][1]):
            b2 = blocks.pop()
            b1 = blocks[-1]
            b1[0] += b2[0]
            b1[1] += b2[1]
            b1[3] = b2[3]

    xs = [0.0] * n
    for swy, sw, i0, i1 in blocks:
        val = max(lo, min(hi, swy / sw))
        for i in range(int(i0), int(i1) + 1):
            xs[i] = val + offsets[i]
    return xs


# ----------------------------------------------------------------------------- Optimizer class
class HierarchyOptimizer:
    def __init__(self, sub: dict, label: str = "",
                 sep_weight: float | None = None, sep_target: float | None = None):
        self.sub = sub
        self.label = label
        self.sep_weight, self.sep_target = resolve_sep_params(sep_weight, sep_target)
        self.P = dict(WIDE_MODE)
        self.nodes: dict[str, dict] = {k: dict(v) for k, v in sub["nodes"].items()}
        self.foundations: list[dict] = [dict(f) for f in sub["foundations"]]
        self.ce: list[tuple[str, str]] = list(sub["ce"])
        self.fe: list[tuple[str, str]] = list(sub["fe"])
        self.all_edges: list[dict] = []
        for a, b in self.ce:
            self.all_edges.append({"a": a, "b": b, "kind": "c", "idx": len(self.all_edges)})
        for a, b in self.fe:
            self.all_edges.append({"a": a, "b": b, "kind": "f", "idx": len(self.all_edges)})
        self.by_prov: dict[str, list[dict]] = {}
        for e in self.all_edges:
            self.by_prov.setdefault(e["b"], []).append(e)
        self.by_user: dict[str, list[dict]] = {}
        for e in self.all_edges:
            self.by_user.setdefault(e["a"], []).append(e)
        self.lvl: dict[str, int] = dict(sub["lvl"])
        self.L = max(self.lvl.values()) if self.lvl else 0
        self.tier_lv: dict[str, int] = {
            k: min(1 if is_demoted_module(k) else 2, self.lvl[k])
            for k in self.nodes
        }
        self.max_tier_lv = max(self.tier_lv.values()) if self.tier_lv else 0
        self.by_f = {f["key"]: f for f in self.foundations}
        self._bw_cache: dict[tuple[str, ...], dict[str, float]] = {}
        self._ce_pairs_cache: dict[tuple[tuple[str, ...], ...], list[tuple[str, str, str, str]]] = {}
        self._ce_disjoint: list[tuple[str, str, str, str]] = [
            (a1, b1, a2, b2)
            for i, (a1, b1) in enumerate(self.ce)
            for a2, b2 in self.ce[i + 1 :]
            if a1 != a2 and b1 != b2
        ]
        self._prov_items: list[tuple[str, list[dict], bool]] = [
            (pk, es, pk in self.by_f) for pk, es in self.by_prov.items()
        ]

        # Precompute intrinsic 80%-scaled box dimensions per node (compact labels -> narrower boxes -> wider channels)
        P = self.P
        nm_pad = 19.2
        sub_pad = 16.0
        sub_gap = 3.2
        meta_pad = 14.4
        for n in self.nodes.values():
            nm_lines = ([n["label"]] if text_width(n["label"], P["nameFs"], 700) + nm_pad <= P["maxW"]
                        else wrap_lines(n["label"], P["nameFs"], 700, P["maxW"] - nm_pad, 2))
            n["nameLines"] = nm_lines
            lw = max((text_width(k, P["subFs"], 500, 0.01) for k, _ in n["subPairs"] if k), default=0.0)
            rw = max((text_width(v, P["subFs"], 500, 0.01) for _, v in n["subPairs"]), default=0.0)
            sub_w = (lw + sub_gap + rw) if lw > 0 else rw
            need_w = max(
                P["minW"],
                max(text_width(s, P["nameFs"], 700) + nm_pad for s in nm_lines),
                sub_w + sub_pad,
                text_width(n["metaText"], P["metaFs"]) + meta_pad,
            )
            n["needW"] = min(P["maxW"], math.ceil(need_w))
            n["needH"] = P["nodeH"] + max(0, n["nSubLines"] - 1) * P["subLh"] + (
                P["nameFs"] + P["nameLhAdd"] if len(nm_lines) > 1 else 0.0
            )

        # Build initial rows & bands grouped by logical tier_lv (with intra-tier sub-rows for intra-tier edges)
        self.R: list[list[str]] = []
        self.band: list[int] = []
        for tv in range(self.max_tier_lv, -1, -1):
            t_nodes = [k for k in self.nodes if self.tier_lv[k] == tv]
            if not t_nodes:
                continue
            t_set = set(t_nodes)
            sub_lvl: dict[str, int] = {}

            def calc_sub(k: str) -> int:
                if k in sub_lvl:
                    return sub_lvl[k]
                ds = [b for a, b in self.ce if a == k and b in t_set]
                v = 1 + max((calc_sub(x) for x in ds), default=-1) if ds else 0
                sub_lvl[k] = v
                return v

            for k in t_nodes:
                calc_sub(k)
            max_sub = max(sub_lvl.values(), default=0)
            b_id = self.max_tier_lv - tv
            for sl in range(max_sub, -1, -1):
                row = sorted((k for k in t_nodes if sub_lvl[k] == sl), key=lambda k: self.nodes[k]["ord"])
                if row:
                    self.R.append(row)
                    self.band.append(b_id)

        # Run baseline barycenter sweep (identical to app.js lines 623-658)
        self._baseline_barycenter_order()

        # Check stage width and wrap any oversized tier row onto 2 rows (matching app.js lines 759-772)
        self.W = TARGET_AVAIL
        self.sx0 = P["gut"] + P["padL"]
        self.sx1 = self.W - P["padR"]
        self.S = self.sx1 - self.sx0
        self._wrap_oversized_rows()

        # Recompute slab dimensions for stage S
        self.F_order: list[str] = [f["key"] for f in self.foundations]
        self.slabH = self._compute_slab_height()

    def by_key(self, k: str) -> dict:
        return self.nodes[k] if k in self.nodes else self.by_f[k]

    def _baseline_barycenter_order(self):
        linked = {k for a, b in self.ce for k in (a, b)}

        def rel():
            pos = {}
            for row in self.R:
                ln = max(1, len(row))
                for i, k in enumerate(row):
                    pos[k] = (i + 0.5) / ln
            return pos

        def crossings():
            pos = rel()
            c = 0
            for i in range(len(self.ce)):
                a1, b1 = self.ce[i]
                for j in range(i + 1, len(self.ce)):
                    a2, b2 = self.ce[j]
                    if a1 != a2 and b1 != b2 and (pos[a1] - pos[a2]) * (pos[b1] - pos[b2]) < 0:
                        c += 1
            return c

        def sweep(row: list[str], up: bool):
            pos = rel()
            key_m = {}
            for k in row:
                if k not in linked:
                    key_m[k] = 2.0 + self.nodes[k]["ord"] / 1e4
                else:
                    nbs = [b if up else a for a, b in self.ce if (a if up else b) == k]
                    key_m[k] = (sum(pos[m] for m in nbs) / len(nbs)) if nbs else pos[k]
            row.sort(key=lambda k: (key_m[k], self.nodes[k]["ord"]))

        if self.R:
            last_r = len(self.R) - 1
            sweep(self.R[last_r], True)
            best = crossings()
            snap = [list(r) for r in self.R]
            for _ in range(6):
                if best == 0:
                    break
                for t in range(1, last_r + 1):
                    sweep(self.R[t], False)
                for t in range(last_r - 1, -1, -1):
                    sweep(self.R[t], True)
                c = crossings()
                if c < best:
                    best = c
                    snap = [list(r) for r in self.R]
            self.R = snap
            for t, row in enumerate(self.R):
                iso = [k for k in row if k not in linked]
                if iso and len(iso) < len(row):
                    core = [k for k in row if k in linked]
                    for i, k in enumerate(iso):
                        if i % 2:
                            core.insert(0, k)
                        else:
                            core.append(k)
                    self.R[t] = core

    def _row_box_widths(self, row: list[str]) -> dict[str, float]:
        """Compute tight box widths for a row: unify only when spread is small (<=22px) so
        saved horizontal space stays available for wide inter-node routing channels."""
        ck = tuple(sorted(row))
        cached = self._bw_cache.get(ck)
        if cached is not None:
            return cached
        P = self.P
        st_off = P["stack"]
        non_g = [self.nodes[k]["needW"] for k in row if not self.nodes[k]["group"]]
        if non_g and (max(non_g) - min(non_g) <= 18):
            uni_w = max(non_g)
            w_uni = {k: max(uni_w, self.nodes[k]["needW"]) if self.nodes[k]["group"] else uni_w for k in row}
            stack = st_off if any(self.nodes[k]["group"] for k in row) else 0
            tot_uni = sum(w_uni.values()) + max(0, len(row) - 1) * P["gapMin"] + stack + 24
            res = w_uni if tot_uni <= self.S else {k: float(self.nodes[k]["needW"]) for k in row}
        else:
            res = {k: float(self.nodes[k]["needW"]) for k in row}
        self._bw_cache[ck] = res
        return res

    def _row_min_width(self, row: list[str]) -> float:
        P = self.P
        ws = self._row_box_widths(row)
        stack = P["stack"] if any(self.nodes[k]["group"] for k in row) else 0
        return sum(ws.values()) + max(0, len(row) - 1) * P["gapMin"] + stack + 24

    def _wrap_oversized_rows(self):
        in_deg: dict[str, int] = {}
        for _, b in self.ce:
            in_deg[b] = in_deg.get(b, 0) + 1
        t = len(self.R) - 1
        while t >= 0:
            row = self.R[t]
            if len(row) >= 2 and self._row_min_width(row) > self.S:
                # Prioritize heavily-used blocks on upper sub-rows so fewer trunks pass through lower rows;
                # choose the smallest balanced row count (2, 3, ...) that fits cleanly inside stage width S.
                orig_idx = {k: i for i, k in enumerate(row)}
                ranked = sorted(row, key=lambda k: (-in_deg.get(k, 0), orig_idx[k]))
                chosen_slices: list[list[str]] | None = None
                for n_split in range(2, len(row) + 1):
                    base, rem = divmod(len(row), n_split)
                    slices: list[list[str]] = []
                    pos = 0
                    for si in range(n_split):
                        sz = base + (1 if si < rem else 0)
                        chunk = set(ranked[pos : pos + sz])
                        pos += sz
                        slices.append([k for k in row if k in chunk])
                    chosen_slices = slices
                    if all(self._row_min_width(sl) <= self.S for sl in slices):
                        break
                if chosen_slices:
                    self.R[t : t + 1] = chosen_slices
                    self.band[t : t + 1] = [self.band[t]] * len(chosen_slices)
            t -= 1
        # Expand W if a single row still needs slightly more than TARGET_AVAIL
        need = max((self._row_min_width(r) for r in self.R), default=0.0)
        if need > self.S:
            self.W = int(math.ceil(self.P["gut"] + self.P["padL"] + need + self.P["padR"]))
            self.sx1 = self.W - self.P["padR"]
            self.S = self.sx1 - self.sx0
            self._bw_cache.clear()

    def _compute_slab_height(self) -> float:
        if not self.foundations:
            return 0.0
        P = self.P
        fn_fs = P["slabNameFs"]
        fs_fs = P["slabSubFs"]
        k = len(self.foundations)
        slab_w = (self.S - (k - 1) * 16.0) / k
        tw = slab_w - 38.0
        max_lines = 1
        for fn in self.foundations:
            cnt_fits = text_width(fn["label"], fn_fs, 700) + text_width(fn["cnt"], fs_fs) + 40 <= slab_w
            n_lines = 0 if cnt_fits else 1
            dlines = [abbr_tech(s.strip()) for s in str(fn["desc"]).split("\n") if s.strip()]
            pairs = []
            for s in dlines:
                m = re.match(r"^([^:]+:)\s*(.*)$", s)
                pairs.append((m.group(1), m.group(2)) if m else ("", s))
            kw = max((text_width(k_, fs_fs) for k_, _ in pairs if k_), default=0.0)
            for k_, v_ in pairs:
                if k_ and kw + 5 + 60 <= tw:
                    vw = tw - kw - 5
                    n_lines += len(wrap_lines(v_, fs_fs, 400, vw, 6))
                else:
                    full = f"{k_} {v_}" if k_ else v_
                    n_lines += len(wrap_lines(full, fs_fs, 400, tw, 6))
            if fn["who"]:
                n_lines += len(wrap_lines(fn["who"], fs_fs, 400, tw, 4))
            max_lines = max(max_lines, n_lines)
        return 36.0 + 17.0 * max_lines

    def _base_gap_h(self, t: int, FL: int, nl: int) -> float:
        """Scale vertical gap height by actual connection clutter (horizontal tracks nl) and boundary type."""
        is_fl = (t + 1 == FL)
        is_inter_comp = (not is_fl) and (self.band[t] != self.band[t + 1])
        if is_fl:
            return min(48.0, max(38.0, 38.0 + max(0, nl - 1) * 6.0))
        if is_inter_comp:
            return min(104.0, max(44.0, 42.0 + nl * 3.2))
        # Intra-tier gap: keep TIER 1 (bottom component band) sub-rows crisp & compact (22-35px)
        if self.band[t] == self.max_tier_lv:
            return min(35.0, 22.0 + min(nl, 6) * 2.1)
        return min(80.0, (24.0 + nl * 2.5) if nl <= 5 else (36.5 + (nl - 5) * 3.6))

    # ------------------------------------------------------------------------- State construction & routing
    def build_state(self, rows: list[list[str]], f_order: list[str],
                    box_x: dict[str, float] | None = None,
                    gutter_pref: dict[tuple[str, int], float] | None = None,
                    inport_x: dict[str, float] | None = None,
                    outport_shift: dict[str, float] | None = None,
                    spine_params: dict[tuple[str, int, int], tuple] | None = None,
                    trib_params: dict[tuple[str, int, int, int], tuple] | None = None,
                    gap_h_extra: dict[int, float] | None = None,
                    baseline_mode: bool = False,
                    emit_svg: bool = False,
                    compute_telemetry: bool = False,
                    samples: int = 10) -> dict:
        """Build complete geometric state, splines, (optional) ribbons, and exact quantitative metrics."""
        P = self.P
        RL = len(rows) - 1
        FL = RL + 1
        tiers = RL + 1 + (1 if f_order else 0)

        row_of: dict[str, int] = {}
        for t, row in enumerate(rows):
            for k in row:
                row_of[k] = t
        for fk in f_order:
            row_of[fk] = FL

        # Box dimensions
        node_h = [max((self.nodes[k]["needH"] for k in row), default=float(P["nodeH"])) for row in rows]
        box_w: dict[str, float] = {}
        for t, row in enumerate(rows):
            box_w.update(self._row_box_widths(row))

        # Horizontal node coordinates
        x_pos: dict[str, float] = {}
        cx_pos: dict[str, float] = {}
        for t, row in enumerate(rows):
            n = len(row)
            if box_x is not None and all(k in box_x for k in row):
                for k in row:
                    x_pos[k] = box_x[k]
                    cx_pos[k] = box_x[k] + 0.5 * box_w[k]
            else:
                st_off = P["stack"]
                sw = sum(box_w[k] + (st_off if self.nodes[k]["group"] else 0.0) for k in row)
                g = max(P["gapMin"], min(P["gapMax"], (self.S - sw) / max(1.0, n - 0.35))) if n > 1 else 0.0
                x = self.sx0 + 0.5 * (self.S - (sw + (n - 1) * g))
                for k in row:
                    x_pos[k] = x
                    cx_pos[k] = x + 0.5 * box_w[k]
                    x += box_w[k] + (st_off if self.nodes[k]["group"] else 0.0) + g

        # Foundation slab placements
        slab_w = (self.S - (len(f_order) - 1) * 16.0) / len(f_order) if f_order else 0.0
        if f_order:
            x = self.sx0
            for fk in f_order:
                box_w[fk] = slab_w
                x_pos[fk] = x
                cx_pos[fk] = x + 0.5 * slab_w
                x += slab_w + 16.0

        # Provider spans
        prov_span: dict[str, tuple[int, int]] = {}
        for pk, es in self.by_prov.items():
            prov_span[pk] = (min(row_of[e["a"]] for e in es), row_of[pk])

        # Edge coordinates dict: edge_idx -> {row_t: x}
        edge_xs: list[dict[int, float]] = [{} for _ in self.all_edges]
        edge_idx = {id(e): i for i, e in enumerate(self.all_edges)}

        # Pass-through gutters per intermediate row t = 1..RL (generous border clearance + adaptive spread)
        PG: dict[int, list[dict]] = {}
        for t in range(1, RL + 1):
            gaps = []
            prev_r = self.sx0 - P["padL"]
            for idx_k, k in enumerate(rows[t]):
                stack_x = P["stack"] if self.nodes[k]["group"] else 0.0
                raw_w = x_pos[k] - prev_r
                clr = min(15.0, max(10.0, raw_w * 0.20)) if idx_k > 0 else 10.0
                gaps.append({
                    "l": prev_r + clr,
                    "r": x_pos[k] - clr,
                    "raw_w": raw_w,
                    "used": [],
                    "inner": idx_k > 0,
                })
                prev_r = x_pos[k] + box_w[k] + stack_x
            raw_right = (self.sx1 + P["padR"]) - prev_r
            gaps.append({
                "l": prev_r + 10.0,
                "r": self.sx1 + P["padR"] - 10.0,
                "raw_w": raw_right,
                "used": [],
                "inner": False,
            })
            for g in gaps:
                g["cap"] = max(0, int((g["r"] - g["l"]) // P["pitch"]) + 1) if g["r"] >= g["l"] else 0
            PG[t] = gaps

            items = []
            for pk, es in self.by_prov.items():
                ta, tb = prov_span[pk]
                if not (ta < t < tb):
                    continue
                active = [e for e in es if row_of[e["a"]] < t]
                froms = list({
                    cx_pos[e["a"]] if row_of[e["a"]] == t - 1 else edge_xs[edge_idx[id(e)]][t - 1]
                    for e in active
                })
                avg_from = sum(froms) / len(froms)
                is_f = pk in self.by_f
                if is_f:
                    lo, hi = x_pos[pk] + 22.0, x_pos[pk] + box_w[pk] - 22.0
                    want = gutter_pref.get((pk, t), avg_from) if gutter_pref else avg_from
                    o = 100 + self.by_f[pk]["ord"]
                else:
                    tx_b = inport_x.get(pk, cx_pos[pk]) if inport_x else cx_pos[pk]
                    w_lin = avg_from + (tx_b - avg_from) / (tb - (t - 1))
                    want = gutter_pref.get((pk, t), w_lin) if gutter_pref else w_lin
                    lo, hi = tx_b - 8.0, tx_b + 8.0
                    o = self.nodes[pk]["ord"]
                aim = min(hi, max(lo, want))
                items.append({"pk": pk, "es": active, "want": want, "aim": aim, "lo": lo, "hi": hi, "o": o})

            items.sort(key=lambda it: (it["want"], it["aim"], it["o"]))

            def dist_gap(g, xv):
                return (g["l"] - xv) if xv < g["l"] else (xv - g["r"] if xv > g["r"] else 0.0)

            for it in items:
                cands = [g for g in gaps if len(g["used"]) < g["cap"]] or [g for g in gaps if g["r"] >= g["l"]] or gaps
                if gutter_pref and (it["pk"], t) in gutter_pref:
                    pref_x = gutter_pref[(it["pk"], t)]
                    g = min(cands, key=lambda g_: (dist_gap(g_, pref_x),
                                                   dist_gap(g_, it["want"]) + 2.0 * max(0.0, it["lo"] - g_["r"], g_["l"] - it["hi"])))
                else:
                    g = min(cands, key=lambda g_: (
                        dist_gap(g_, it["want"]) + 2.0 * max(0.0, it["lo"] - g_["r"], g_["l"] - it["hi"]),
                        dist_gap(g_, it["want"]),
                    ))
                g["used"].append(it)

            for g in gaps:
                if not g["used"]:
                    continue

                def at(it):
                    if gutter_pref and (it["pk"], t) in gutter_pref:
                        return min(g["r"], max(g["l"], gutter_pref[(it["pk"], t)]))
                    if g["l"] <= it["aim"] <= g["r"]:
                        w_ = it["aim"]
                    elif g["inner"]:
                        w_ = 0.5 * (g["l"] + g["r"])
                    else:
                        w_ = min(g["r"] - 14.0, max(g["l"] + 14.0, it["aim"]))
                    lo_ = max(g["l"], it["lo"])
                    hi_ = min(g["r"], it["hi"])
                    if lo_ <= hi_:
                        return min(hi_, max(lo_, w_))
                    return min(g["r"], max(g["l"], w_))

                u_list = sorted(
                    ({"it": it, "x": at(it)} for it in g["used"]),
                    key=lambda p: (p["x"], p["it"]["aim"], p["it"]["want"], p["it"]["o"])
                    if (gutter_pref and any((it_["pk"], t) in gutter_pref for it_ in g["used"]))
                    else (p["it"]["aim"], p["x"], p["it"]["want"], p["it"]["o"]),
                )
                m_u = len(u_list)
                span_g = max(0.0, g["r"] - g["l"])
                # Spread parallel trunks comfortably across the widened routing channel
                if m_u > 1:
                    if not baseline_mode and self.sep_weight > 0.0:
                        avg_w = sum(sw_of(len(p["it"]["es"]), p["it"]["pk"] in self.by_f) for p in u_list) / m_u
                        want_pitch = max(18.0, avg_w + self.sep_target)
                        eff_pitch = min(want_pitch, max(P["pitch"], span_g / max(1.0, m_u - 0.15)))
                    else:
                        eff_pitch = min(18.0, max(P["pitch"], span_g / (m_u + 0.5)))
                    if (m_u - 1) * eff_pitch > span_g:
                        eff_pitch = span_g / (m_u - 1)
                else:
                    eff_pitch = P["pitch"]
                has_pref = bool(gutter_pref and any((p["it"]["pk"], t) in gutter_pref for p in u_list))
                if m_u > 1 and has_pref:
                    # Honor explicit gutter_pref via exact 1D separation projection inside [g["l"], g["r"]]
                    tgts = [p["x"] for p in u_list]
                    wts = [2.0 if (p["it"]["pk"], t) in gutter_pref else 1.0 for p in u_list]
                    xs_proj = project_row_x(tgts, wts, [0.0] * m_u, [eff_pitch] * (m_u - 1), g["l"], g["r"])
                    for i, u_ in enumerate(u_list):
                        u_["x"] = xs_proj[i]
                elif m_u > 1 and g["inner"]:
                    # Center the trunk bundle inside the channel while pulling gently toward mean aim
                    bundle_w = (m_u - 1) * eff_pitch
                    mean_aim = sum(p["x"] for p in u_list) / m_u
                    chan_mid = 0.5 * (g["l"] + g["r"])
                    ctr = 0.55 * mean_aim + 0.45 * chan_mid
                    x0_b = max(g["l"], min(g["r"] - bundle_w, ctr - 0.5 * bundle_w))
                    for i, u_ in enumerate(u_list):
                        u_["x"] = x0_b + i * eff_pitch
                else:
                    for i in range(1, m_u):
                        u_list[i]["x"] = max(u_list[i]["x"], u_list[i - 1]["x"] + eff_pitch)
                    if u_list[-1]["x"] > g["r"]:
                        u_list[-1]["x"] = g["r"]
                        for i in range(m_u - 2, -1, -1):
                            u_list[i]["x"] = min(u_list[i]["x"], u_list[i + 1]["x"] - eff_pitch)
                        if u_list[0]["x"] < g["l"]:
                            sp = span_g / max(1, m_u - 1) if m_u > 1 else 0.0
                            for i, u_ in enumerate(u_list):
                                u_["x"] = g["l"] + i * sp
                for u_ in u_list:
                    for e in u_["it"]["es"]:
                        edge_xs[edge_idx[id(e)]][t] = u_["x"]

        # Out-ports along each box's bottom
        for k, n in self.nodes.items():
            t = row_of[k]
            outs = []
            for e in self.by_user.get(k, []):
                b_key = e["b"]
                tb = row_of[b_key]
                if tb == t + 1:
                    if e["kind"] == "f":
                        nx = min(x_pos[b_key] + box_w[b_key] - 16.0, max(x_pos[b_key] + 16.0, cx_pos[k]))
                    else:
                        nx = inport_x.get(b_key, cx_pos[b_key]) if inport_x else cx_pos[b_key]
                else:
                    nx = edge_xs[edge_idx[id(e)]][t + 1]
                o_b = (100 + self.by_f[b_key]["ord"]) if b_key in self.by_f else self.nodes[b_key]["ord"]
                outs.append((nx, o_b, e))
            outs.sort(key=lambda item: (item[0], item[1]))
            cnt = len(outs)
            if cnt:
                if not baseline_mode and self.sep_weight > 0.0:
                    inset = 10.0
                    max_sp = min(30.0, max(22.0, 4.0 + self.sep_target * 1.4))
                else:
                    inset = 12.8
                    max_sp = 22.0
                sp = min(max_sp, (box_w[k] - 2.0 * inset) / (cnt - 1)) if cnt > 1 else 0.0
                half_span = 0.5 * (cnt - 1) * sp
                shift = outport_shift.get(k, 0.0) if outport_shift else 0.0
                max_shift = max(0.0, 0.5 * box_w[k] - inset - half_span)
                shift = max(-max_shift, min(max_shift, shift))
                center = cx_pos[k] + shift
                for i, (_, _, e) in enumerate(outs):
                    edge_xs[edge_idx[id(e)]][t] = center + (i - 0.5 * (cnt - 1)) * sp

        # Component provider in-ports
        for k in self.nodes:
            ins = self.by_prov.get(k)
            if ins:
                t = row_of[k]
                px = cx_pos[k]
                if inport_x and k in inport_x:
                    lim = min(18.0, box_w[k] * 0.20) if (not baseline_mode and self.sep_weight > 0.0) else min(12.0, box_w[k] * 0.12)
                    px = max(cx_pos[k] - lim, min(cx_pos[k] + lim, inport_x[k]))
                for e in ins:
                    edge_xs[edge_idx[id(e)]][t] = px

        # Foundation slab in-ports
        for fk in f_order:
            es = self.by_prov.get(fk, [])
            if not es:
                continue
            lo = x_pos[fk] + 24.0
            hi = x_pos[fk] + box_w[fk] - 24.0
            if inport_x and fk in inport_x:
                px = min(hi, max(lo, inport_x[fk]))
            else:
                upper = [e for e in es if row_of[e["a"]] < RL]
                aim = (edge_xs[edge_idx[id(upper[0])]][RL] if upper
                       else sum(edge_xs[edge_idx[id(e)]][RL] for e in es) / len(es))
                px = min(hi, max(lo, aim))
            for e in es:
                edge_xs[edge_idx[id(e)]][FL] = px

        # Solve track ordering & crossings per gap
        gap_tracks: list[int] = []
        gap_segs: list[list[dict]] = []
        total_crossings = 0
        for t in range(tiers - 1):
            groups: dict[str, dict] = {}
            for i, e in enumerate(self.all_edges):
                ta, tb = row_of[e["a"]], row_of[e["b"]]
                if ta > t or tb < t + 1:
                    continue
                gk = f"p:{e['b']}"
                g = groups.setdefault(gk, {"key": gk, "pk": e["b"], "es": [], "ups": [], "downs": [], "src": {}, "dst": {}})
                g["es"].append(e)
                xu = edge_xs[i][t]
                xd = edge_xs[i][t + 1]
                if not any(abs(x - xu) < 0.5 for x in g["ups"]):
                    g["ups"].append(xu)
                    if ta == t:
                        g["src"][xu] = e["a"]
                if not any(abs(x - xd) < 0.5 for x in g["downs"]):
                    g["downs"].append(xd)
                    if tb == t + 1:
                        g["dst"][xd] = e["b"]
            segs = list(groups.values())
            for s in segs:
                s["from"] = set(s["src"].values())
                s["to"] = set(s["dst"].values())
            nl, cross = solve_gap_tracks(segs, fast=True)
            gap_tracks.append(nl)
            gap_segs.append(segs)
            total_crossings += cross

        # Vertical coordinates (relative to topH = 0): scale gap heights by connection clutter so
        # clean gaps (TIER 1 sub-rows, TIER 1->TIER 0) stay compact while busy upper gaps keep breathing room
        st_off = P["stack"]
        def row_h_fn(t: int) -> float:
            if t == FL:
                return self.slabH + P["depth"]
            return node_h[t] + (st_off if any(self.nodes[k]["group"] for k in rows[t]) else 0.0)

        row_top: list[float] = []
        gap_h: list[float] = []
        y = 20.0
        for t in range(tiers):
            row_top.append(y)
            y += row_h_fn(t)
            if t < tiers - 1:
                nl = gap_tracks[t]
                base_gh = self._base_gap_h(t, FL, nl)
                extra_gh = max(0.0, min(44.0, gap_h_extra.get(t, 0.0))) if gap_h_extra else 0.0
                gh = base_gh + extra_gh
                gap_h.append(gh)
                y += gh
        H_body = int(math.ceil(y + 20.0))

        # Box AABBs for exact collision checking
        all_boxes = []
        for t, row in enumerate(rows):
            for k in row:
                st = st_off if self.nodes[k]["group"] else 0.0
                all_boxes.append((k, t, x_pos[k], row_top[t], x_pos[k] + box_w[k] + st, row_top[t] + node_h[t] + st))
        for fk in f_order:
            all_boxes.append((fk, FL, x_pos[fk], row_top[FL], x_pos[fk] + box_w[fk], row_top[FL] + self.slabH + P["depth"]))

        # Construct spline geometry per provider trunk + per-edge highlight paths + exact metrics
        total_len = 0.0
        total_bend = 0.0
        total_kpeak = 0.0
        max_curv = 0.0
        collisions = 0
        trunks_out = []
        edge_paths: dict[int, list[str]] = {}
        gap_traces: list[list[tuple[str, tuple]]] = [[] for _ in range(max(0, tiers - 1))]
        row_gutters: list[list[tuple[str, float, float, float]]] = [[] for _ in range(tiers)]
        need_sep = (self.sep_weight > 0.0) or compute_telemetry
        n_sp_pts = 7 if (emit_svg or compute_telemetry) else 5
        n_tr_pts = 5 if (emit_svg or compute_telemetry) else 4
        if not (emit_svg or compute_telemetry) and samples > 8:
            samples = 8

        # Paint order: foundations first, then component providers by descending fan-in
        comp_provs = sorted(
            (k for k in self.nodes if k in self.by_prov),
            key=lambda k: (-len(self.by_prov[k]), row_of[k], cx_pos[k]),
        )
        prov_order = [fk for fk in f_order if fk in self.by_prov] + comp_provs

        boxes_by_gap = [[b for b in all_boxes if b[1] in (tg, tg + 1)] for tg in range(max(0, tiers - 1))]

        def check_cubics_collision(cubics, t_gap: int) -> int:
            """Check every interior sample of cubics against boxes in rows t_gap and t_gap+1,
            using exact convex-hull AABB pre-rejection."""
            near_boxes = boxes_by_gap[t_gap]
            hits_c = 0
            n_c = len(cubics)
            for ci, c in enumerate(cubics):
                p0, p1, p2, p3 = c
                xlo = min(p0[0], p1[0], p2[0], p3[0]) - 4.0
                xhi = max(p0[0], p1[0], p2[0], p3[0]) + 4.0
                ylo = min(p0[1], p1[1], p2[1], p3[1]) - 1.5
                yhi = max(p0[1], p1[1], p2[1], p3[1]) + 1.5
                cand = [b for b in near_boxes if b[4] > xlo and b[2] < xhi and b[5] > ylo and b[3] < yhi]
                if not cand:
                    continue
                p0x, p0y = p0
                p1x, p1y = p1
                p2x, p2y = p2
                p3x, p3y = p3
                si_lo = 2 if ci == 0 else 1
                si_hi = 15 if ci == n_c - 1 else 16
                for si in range(si_lo, si_hi):
                    tt = si * 0.0625
                    mt = 1.0 - tt
                    mt2 = mt * mt
                    t2 = tt * tt
                    px = mt2 * mt * p0x + 3.0 * mt2 * tt * p1x + 3.0 * mt * t2 * p2x + t2 * tt * p3x
                    py = mt2 * mt * p0y + 3.0 * mt2 * tt * p1y + 3.0 * mt * t2 * p2y + t2 * tt * p3y
                    for _, _, bx0, by0, bx1, by1 in cand:
                        if bx0 - 4.0 < px < bx1 + 4.0 and by0 - 1.5 < py < by1 + 1.5:
                            hits_c += 1
                            break
            return hits_c

        def append_edge_seg(elist, seg_d: str):
            for e in elist:
                ei = edge_idx[id(e)]
                arr = edge_paths.setdefault(ei, [])
                if arr:
                    arr.append(re.sub(r"^M[^ ]+\s*", "", seg_d))
                else:
                    arr.append(seg_d)

        for pk in prov_order:
            es = self.by_prov[pk]
            is_f = pk in self.by_f
            t_min, tb = prov_span[pk]
            xe = edge_xs[edge_idx[id(es[0])]][tb]
            ye = row_top[tb]
            tip_y = ye - 2.2
            sw_end = sw_of(len(es), is_f)
            ah_w = max(4.0, sw_end * 1.15 + 2.0)
            ah_h = max(7.5, sw_end * 1.35 + 4.5)
            notch = min(2.2, ah_h * 0.24)
            port_w = max(12.0, min(28.0, ah_w * 1.9))

            shapes: list[str] = []
            hits: list[str] = []
            pins: list[list[float]] = []

            for t in range(t_min, tb):
                cont = [e for e in es if row_of[e["a"]] < t]
                fresh = [e for e in es if row_of[e["a"]] == t]
                gap_top = row_top[t] + row_h_fn(t)
                raw = []
                if cont:
                    cx = edge_xs[edge_idx[id(cont[0])]][t]
                    wc = sw_of(len(cont), is_f)
                    # Check gutter collision against boxes in row t
                    for _, bt, bx0, by0, bx1, by1 in all_boxes:
                        if bt == t and bx0 - 6.0 < cx < bx1 + 6.0:
                            collisions += 1
                    seg_len = max(0.0, gap_top - row_top[t])
                    total_len += seg_len
                    if need_sep and seg_len > 1.0:
                        row_gutters[t].append((pk, cx, 0.5 * wc, seg_len))
                    if emit_svg:
                        shapes.append(v_ribbon(cx, row_top[t] - 0.3, gap_top + 0.3, wc, wc))
                        hd = f"M{f1(cx)},{f1(row_top[t])} L{f1(cx)},{f1(gap_top)}"
                        hits.append(hd)
                        append_edge_seg(cont, hd)
                    raw.append({"x": cx, "yTop": gap_top, "w": len(cont), "es": list(cont)})

                for e in fresh:
                    ak = e["a"]
                    y0 = row_top[t] + node_h[t] + (st_off if self.nodes[ak]["group"] else 0.0)
                    ex0 = edge_xs[edge_idx[id(e)]][t]
                    raw.append({"x": ex0, "yTop": y0, "w": 1, "es": [e]})
                    if emit_svg:
                        pins.append([round(ex0, 1), round(y0, 1)])

                streams = []
                for u_item in raw:
                    ex_m = next((q for q in streams if abs(q["x"] - u_item["x"]) < 0.5), None)
                    if ex_m:
                        ex_m["w"] += u_item["w"]
                        ex_m["yTop"] = min(ex_m["yTop"], u_item["yTop"])
                        ex_m["es"].extend(u_item["es"])
                    else:
                        streams.append({"x": u_item["x"], "yTop": u_item["yTop"], "w": u_item["w"], "es": list(u_item["es"])})

                total_w = len(cont) + len(fresh)
                w_tot = sw_of(total_w, is_f)
                x_down = edge_xs[edge_idx[id((cont or fresh)[0])]][t + 1]
                is_final = (t + 1 == tb)
                y_bot = (tip_y - ah_h + notch + 0.6) if is_final else (row_top[t + 1] + 0.4)

                seg_info = next((q for q in gap_segs[t] if q["key"] == f"p:{pk}"), None)
                if baseline_mode:
                    nl_t = gap_tracks[t] or 1
                    lv_t = seg_info["lv"] if (seg_info and seg_info["lv"] is not None) else 0.5 * (nl_t - 1)
                    u_flex = 0.5 if nl_t <= 1 else 0.5 + (lv_t / (nl_t - 1) - 0.5) * min(0.46, 0.14 * (nl_t - 1))
                else:
                    # Local overlap track rank keeps uncrowded curves near u=0.5 while spreading crowded bands
                    nl_loc = seg_info.get("local_nl", 1) if (seg_info and seg_info["lv"] is not None) else 1
                    lv_loc = seg_info.get("local_lv", 0) if (seg_info and seg_info["lv"] is not None) else 0
                    if self.sep_weight > 0.0:
                        spread_u = min(0.46, 0.11 * (nl_loc - 1))
                    else:
                        spread_u = min(0.36, 0.10 * (nl_loc - 1))
                    u_flex = 0.5 if nl_loc <= 1 else 0.5 + (lv_loc / (nl_loc - 1) - 0.5) * spread_u

                # Pure vertical drop
                if len(streams) == 1 and abs(streams[0]["x"] - x_down) <= 0.5:
                    st = streams[0]
                    w0 = sw_of(st["w"], is_f)
                    v_len = max(0.0, y_bot - st["yTop"])
                    total_len += v_len
                    if need_sep and v_len > 4.0:
                        gap_traces[t].append((pk, sample_vert_sep(x_down, st["yTop"], y_bot, 0.5 * w0, 0.5 * w_tot, n_tr_pts)))
                    if emit_svg:
                        shapes.append(v_ribbon(x_down, st["yTop"], y_bot, w0, w_tot))
                        hd = f"M{f1(x_down)},{f1(st['yTop'])} L{f1(x_down)},{f1(y_bot)}"
                        hits.append(hd)
                        append_edge_seg(st["es"], hd)
                    continue

                neck = min(7.5, max(3.5, (y_bot - gap_top) * 0.14)) if is_final else (3.5 if len(streams) > 1 else 0.0)
                y_merge = y_bot - neck
                left = sorted((u for u in streams if u["x"] < x_down - 0.5), key=lambda u: u["x"])
                right = sorted((u for u in streams if u["x"] > x_down + 0.5), key=lambda u: -u["x"])
                mid = [u for u in streams if abs(u["x"] - x_down) <= 0.5]
                mid_w = sum(u["w"] for u in mid)
                w_m = sw_of(mid_w, is_f) if mid_w else 0.0
                multi_side = (bool(left) and bool(right)) or bool(mid)

                def neck_seg(x_from: float) -> str:
                    if neck <= 0.2:
                        return f" L{f1(x_down)},{f1(y_bot)}" if abs(x_from - x_down) > 0.15 else ""
                    if abs(x_from - x_down) <= 0.15:
                        return f" L{f1(x_down)},{f1(y_bot)}"
                    ym_n = 0.5 * (y_merge + y_bot)
                    return f" C{f1(x_from)},{f1(ym_n)} {f1(x_down)},{f1(ym_n)} {f1(x_down)},{f1(y_bot)}"

                def build_side(side: list[dict], d: int):
                    nonlocal total_len, total_bend, total_kpeak, max_curv, collisions
                    if not side:
                        return
                    side_cnt = sum(u["w"] for u in side)
                    w_side_end = sw_of(side_cnt, is_f)
                    x_target = (x_down - d * max(0.0, 0.5 * (w_tot - w_side_end))) if multi_side else x_down
                    outer = side[0]
                    sp_key = (pk, t, d)
                    if baseline_mode:
                        spine = make_spine_baseline(outer["x"], outer["yTop"], x_target, y_merge, u_flex, gap_top, multi_side)
                    elif spine_params and sp_key in spine_params:
                        u_p, a1, a2, b1, b2, sf, one_c = spine_params[sp_key]
                        spine = make_spine_param(outer["x"], outer["yTop"], x_target, y_merge, gap_top, u_p, a1, a2, b1, b2, sf, one_c)
                    else:
                        adx = abs(x_target - outer["x"])
                        dy_s = y_merge - outer["yTop"]
                        u_def = max(0.32, u_flex) if len(side) > 1 else u_flex
                        if adx < 55.0:
                            spine = make_spine_param(outer["x"], outer["yTop"], x_target, y_merge, gap_top,
                                                     u_def, 0.58, 0.54 if multi_side else 0.58, 1.5, 1.5, 0.35, one_cubic=True)
                        elif dy_s < 52.0 and adx > dy_s * 3.2:
                            spine = make_spine_param(outer["x"], outer["yTop"], x_target, y_merge, gap_top,
                                                     u_def, 0.88, 0.88, 1.0, 1.0, 0.24, one_cubic=2)
                        else:
                            spine = make_spine_param(outer["x"], outer["yTop"], x_target, y_merge, gap_top,
                                                     u_def, 0.88, 0.84 if multi_side else 0.88,
                                                     1.55, 1.55, 0.28, one_cubic=False)

                    s_len, s_bend, s_maxk, _ = cubic_curve_metrics(spine, samples=samples)
                    total_len += s_len
                    total_bend += s_bend
                    total_kpeak += curve_peak_pen(s_maxk)
                    if s_maxk > max_curv:
                        max_curv = s_maxk
                    collisions += check_cubics_collision(spine, t)
                    ramps = []
                    cum = outer["w"]
                    w0 = sw_of(cum, is_f)
                    if need_sep:
                        gap_traces[t].append((pk, sample_cubics_sep(spine, 0.5 * w0, 0.5 * w_side_end, s_len, n_sp_pts)))
                    if emit_svg:
                        append_edge_seg(outer["es"], cubics_to_d(spine) + neck_seg(x_target))

                    for idx_u in range(1, len(side)):
                        u_st = side[idx_u]
                        w_u = sw_of(u_st["w"], is_f)
                        rem = (x_target - u_st["x"]) * d
                        cum_next = cum + u_st["w"]
                        w_prev = sw_of(cum, is_f)
                        w_next = sw_of(cum_next, is_f)

                        tk = (pk, t, d, idx_u)
                        if not baseline_mode and trib_params and tk in trib_params:
                            s_join, d1_f, d2_f = trib_params[tk]
                        else:
                            s_join = 1.0
                            if rem > (22.0 if baseline_mode else 28.0):
                                if baseline_mode:
                                    x_aim = u_st["x"] + d * min(rem * 0.48, max(20.0, rem * 0.30))
                                    min_drop = min(18.0, (y_merge - u_st["yTop"]) * 0.42)
                                else:
                                    x_aim = u_st["x"] + d * min(rem * 0.62, max(34.0, rem * 0.42))
                                    min_drop = min(28.0, (y_merge - u_st["yTop"]) * 0.48)
                                s_join = find_spine_join(spine, x_aim, u_st["yTop"] + min_drop, d)
                            d1_f, d2_f = (0.55, 0.45) if baseline_mode else (0.78, 0.54)

                        jx, jy, jdx, jdy, *_ = eval_spline(spine, s_join)
                        j_len = math.hypot(jdx, jdy) or 1.0
                        ux, uy = jdx / j_len, jdy / j_len
                        if s_join >= 0.98:
                            if baseline_mode:
                                trib_c = make_spine_baseline(u_st["x"], u_st["yTop"], x_target, y_merge,
                                                             min(0.73, u_flex + 0.08), gap_top, True)
                            else:
                                adx_u = abs(x_target - u_st["x"])
                                trib_c = make_spine_param(u_st["x"], u_st["yTop"], x_target, y_merge, gap_top,
                                                          min(0.66, max(0.36, u_flex + 0.06)),
                                                          0.64 if adx_u < 65.0 else 0.86,
                                                          0.60 if adx_u < 65.0 else 0.84,
                                                          1.50, 1.50, 0.30,
                                                          one_cubic=(adx_u < 65.0))
                        else:
                            trib_c = [make_trib_cubic(u_st["x"], u_st["yTop"], jx, jy, ux, uy, gap_top, d1_f, d2_f)]

                        t_len, t_bend, t_maxk, _ = cubic_curve_metrics(trib_c, samples=samples)
                        total_len += t_len
                        total_bend += t_bend
                        total_kpeak += curve_peak_pen(t_maxk)
                        if t_maxk > max_curv:
                            max_curv = t_maxk
                        collisions += check_cubics_collision(trib_c, t)
                        if need_sep:
                            gap_traces[t].append((pk, sample_cubics_sep(trib_c, 0.5 * w_u, 0.5 * w_u, t_len, n_tr_pts)))

                        if emit_svg:
                            ramps.append((s_join, 0.5 * (w_next - w_prev)))
                            h_start = 0.5 * w_u
                            h_spine_join = 0.5 * w0 + sum(
                                dw * smoothstep(max(0.0, sj - 0.11), min(1.0, sj + 0.04), s_join) for sj, dw in ramps
                            )
                            h_end = min(0.5 * w_u, 0.5 * w_next, h_spine_join)
                            trib_rib = ribbon_from_cubics(
                                trib_c, lambda sv, hs=h_start, he=h_end: hs + (he - hs) * smoothstep(0.20, 0.95, sv), 6
                            )
                            trib_d = cubics_to_d(trib_c)
                            if trib_rib:
                                shapes.append(trib_rib)
                            if trib_d:
                                hits.append(trib_d)
                            tail = [] if s_join >= 0.98 else tail_spline(spine, s_join)
                            tail_d = re.sub(r"^M[^ ]+\s*", "", cubics_to_d(tail)) if tail else ""
                            append_edge_seg(u_st["es"], trib_d + (" " + tail_d if tail_d else "") + neck_seg(x_target))
                        cum = cum_next

                    if emit_svg:
                        def half_w_at(sv: float, w0_=w0, ramps_=ramps) -> float:
                            h = 0.5 * w0_
                            for sj, dw in ramps_:
                                h += dw * smoothstep(max(0.0, sj - 0.11), min(1.0, sj + 0.04), sv)
                            return h

                        segs_per = 6 if abs(x_target - outer["x"]) > 160.0 else 5
                        sp_rib = ribbon_from_cubics(spine, half_w_at, segs_per)
                        sp_d = cubics_to_d(spine)
                        if sp_rib:
                            shapes.append(sp_rib)
                        if sp_d:
                            hits.append(sp_d)

                build_side(left, 1)
                build_side(right, -1)

                if mid:
                    y_top_m = min(u["yTop"] for u in mid)
                    m_len = max(0.0, y_merge - y_top_m)
                    total_len += m_len
                    if need_sep and m_len > 4.0:
                        gap_traces[t].append((pk, sample_vert_sep(x_down, y_top_m, y_merge, 0.5 * w_m, 0.5 * w_m, n_tr_pts)))
                    if emit_svg:
                        if not left or not right:
                            d_m = 1 if left else -1
                            hm, ht = 0.5 * w_m, 0.5 * w_tot
                            y_flare = max(y_top_m, y_merge - min(20.0, (y_merge - y_top_m) * 0.55))
                            yc = 0.5 * (y_flare + y_merge)
                            xl0, xr0 = x_down - hm, x_down + hm
                            xl1 = (x_down - hm) if d_m > 0 else (x_down - ht)
                            xr1 = (x_down + ht) if d_m > 0 else (x_down + hm)
                            shapes.append(
                                f"M{f1(xl0)},{f1(y_top_m)} L{f1(xl0)},{f1(y_flare)} "
                                f"C{f1(xl0)},{f1(yc)} {f1(xl1)},{f1(yc)} {f1(xl1)},{f1(y_merge)} "
                                f"L{f1(xr1)},{f1(y_merge)} "
                                f"C{f1(xr1)},{f1(yc)} {f1(xr0)},{f1(yc)} {f1(xr0)},{f1(y_flare)} "
                                f"L{f1(xr0)},{f1(y_top_m)} Z"
                            )
                        else:
                            shapes.append(v_ribbon(x_down, y_top_m, y_merge + 0.4, w_m, w_m))
                        hd = f"M{f1(x_down)},{f1(y_top_m)} L{f1(x_down)},{f1(y_merge)}"
                        hits.append(hd)
                        append_edge_seg([e for u in mid for e in u["es"]], f"M{f1(x_down)},{f1(y_top_m)} L{f1(x_down)},{f1(y_bot)}")

                if neck > 0.2:
                    total_len += max(0.0, y_bot - y_merge)
                    if emit_svg:
                        shapes.append(v_ribbon(x_down, y_merge - 0.4, y_bot, w_tot, w_tot))
                        hits.append(f"M{f1(x_down)},{f1(y_merge)} L{f1(x_down)},{f1(y_bot)}")

            if emit_svg:
                ah_d = (f"M{f1(xe - ah_w)},{f1(tip_y - ah_h)} "
                        f"Q{f1(xe)},{f1(tip_y - ah_h + notch)} {f1(xe + ah_w)},{f1(tip_y - ah_h)} "
                        f"L{f1(xe)},{f1(tip_y)} Z")
                users = []
                seen_u = set()
                for e in es:
                    if e["a"] not in seen_u:
                        seen_u.add(e["a"])
                        users.append(e["a"])
                trunks_out.append({
                    "pk": pk,
                    "isF": is_f,
                    "xe": round(xe, 1),
                    "ye": round(ye, 1),
                    "portW": round(port_w, 1),
                    "ahD": ah_d,
                    "users": users,
                    "pins": pins,
                    "shapes": [s for s in shapes if s],
                    "hits": [h for h in hits if h],
                })

        # Parallelism-weighted edge-to-edge trace-to-trace separation penalty & optional telemetry
        if need_sep:
            sep_pen, sep_telem = eval_trace_separation(gap_traces, row_gutters, self.sep_target,
                                                       compute_telemetry=compute_telemetry)
        else:
            sep_pen, sep_telem = 0.0, None

        edges_out = []
        if emit_svg:
            for i, e in enumerate(self.all_edges):
                ak, bk = e["a"], e["b"]
                ta, tb = row_of[ak], row_of[bk]
                x0 = edge_xs[i][ta]
                y0 = row_top[ta] + node_h[ta] + (st_off if self.nodes[ak]["group"] else 0.0)
                xe = edge_xs[i][tb]
                ye = row_top[tb]
                tip_y = ye - 2.2
                segs = edge_paths.get(i, [])
                d_str = (f"{' '.join(segs)} L{f1(xe)},{f1(tip_y - 5.2)}"
                         if segs else f"M{f1(x0)},{f1(y0)} L{f1(xe)},{f1(tip_y - 5.2)}")
                edges_out.append({
                    "a": ak,
                    "b": bk,
                    "isF": e["kind"] == "f",
                    "x0": round(x0, 1),
                    "y0": round(y0, 1),
                    "xe": round(xe, 1),
                    "ye": round(ye, 1),
                    "d": d_str,
                })

        sharpness = total_bend + KMAX_WEIGHT * max_curv
        objective = (
            total_len
            + W_SHARP * sharpness
            + total_kpeak
            + W_CROSS * total_crossings
            + self.sep_weight * sep_pen
            + 1e6 * collisions
        )

        metrics_dict = {
            "length": round(total_len, 1),
            "bending_energy": round(total_bend, 4),
            "max_curvature": round(max_curv, 4),
            "sharpness": round(sharpness, 4),
            "kpeak_pen": round(total_kpeak, 1),
            "crossings": int(total_crossings),
            "collisions": int(collisions),
            "sep_pen": round(sep_pen, 2),
            "objective": round(objective, 1),
        }
        if sep_telem is not None:
            metrics_dict.update(sep_telem)

        return {
            "rows": [list(r) for r in rows],
            "fOrder": list(f_order),
            "rowOf": row_of,
            "xPos": x_pos,
            "cxPos": cx_pos,
            "boxW": box_w,
            "nodeH": node_h,
            "rowTop": row_top,
            "gapH": gap_h,
            "gapTracks": gap_tracks,
            "gapSegs": gap_segs,
            "PG": PG,
            "edgeXs": edge_xs,
            "H": H_body,
            "trunks": trunks_out,
            "edges": edges_out,
            "metrics": metrics_dict,
        }

    # ------------------------------------------------------------------------- Fast topological proxy for discrete search
    def _fast_order_cost(self, rows: list[list[str]], f_order: list[str]) -> float:
        """Ultra-fast exact-topology proxy evaluating wire length, crossings, and bend energy
        across all providers & foundation slabs during discrete intra-tier search."""
        P = self.P
        gap_min = P["gapMin"]
        gap_max = P["gapMax"]
        node_h_def = float(P["nodeH"])
        nodes = self.nodes
        S = self.S
        sx0 = self.sx0
        RL = len(rows) - 1
        FL = RL + 1
        row_of: dict[str, int] = {}
        cx: dict[str, float] = {}
        ry = [0.0] * (FL + 1)
        y = 24.0
        for t, row in enumerate(rows):
            ws = self._row_box_widths(row)
            n = len(row)
            sw = 0.0
            nh = node_h_def
            has_g = False
            for k in row:
                sw += ws[k]
                nd = nodes[k]
                if nd["needH"] > nh:
                    nh = nd["needH"]
                if nd["group"]:
                    has_g = True
            if n > 1:
                g = (S - sw) / max(1.0, n - 0.35)
                if g < gap_min:
                    g = gap_min
                elif g > gap_max:
                    g = gap_max
            else:
                g = 0.0
            x = sx0 + 0.5 * (S - (sw + (n - 1) * g))
            for k in row:
                row_of[k] = t
                wk = ws[k]
                cx[k] = x + 0.5 * wk
                x += wk + g
            ry[t] = y
            is_fl = (t + 1 == FL)
            is_inter_comp = (not is_fl) and (self.band[t] != self.band[t + 1])
            intra_g = 30.0 if self.band[t] == self.max_tier_lv else 56.0
            y += nh + (P["stack"] if has_g else 0.0) + (84.0 if is_inter_comp else (42.0 if is_fl else intra_g))
        slab_w = 0.0
        if f_order:
            slab_w = (S - (len(f_order) - 1) * 16.0) / len(f_order)
            x = sx0
            half_sw = 0.5 * slab_w
            for fk in f_order:
                row_of[fk] = FL
                cx[fk] = x + half_sw
                x += slab_w + 16.0
            ry[FL] = y

        # Merged trunk wire length + horizontal bend penalty per provider
        wire = 0.0
        half_sw_pad = 0.5 * slab_w - 24.0
        for pk, es, is_f in self._prov_items:
            tb = row_of[pk]
            t_min = tb
            sum_u = 0.0
            for e in es:
                ak = e["a"]
                ta = row_of[ak]
                if ta < t_min:
                    t_min = ta
                if is_f:
                    sum_u += cx[ak]
            wire += ry[tb] - ry[t_min]
            xb = cx[pk]
            if is_f:
                avg_u = sum_u / len(es)
                lo_f = xb - half_sw_pad
                hi_f = xb + half_sw_pad
                if avg_u < lo_f:
                    xb = lo_f
                elif avg_u > hi_f:
                    xb = hi_f
                else:
                    xb = avg_u
            # Initial trunk_x at t_min
            tx_sum = 0.0
            tx_cnt = 0
            for e in es:
                ak = e["a"]
                if row_of[ak] == t_min:
                    tx_sum += cx[ak]
                    tx_cnt += 1
            trunk_x = tx_sum / tx_cnt if tx_cnt else xb
            w_f = 0.85 if is_f else 1.15
            for t in range(t_min, tb):
                next_x = xb if t + 1 == tb else (trunk_x + (xb - trunk_x) / (tb - t))
                p_lo = next_x
                p_hi = next_x
                n_pts = 0
                if t > t_min:
                    if trunk_x < p_lo:
                        p_lo = trunk_x
                    if trunk_x > p_hi:
                        p_hi = trunk_x
                    n_pts = 1
                for e in es:
                    ak = e["a"]
                    if row_of[ak] == t:
                        xv = cx[ak]
                        if xv < p_lo:
                            p_lo = xv
                        if xv > p_hi:
                            p_hi = xv
                        n_pts += 1
                span_x = p_hi - p_lo
                wire += span_x * w_f + 0.0012 * span_x * span_x
                if n_pts > 2:
                    wire += 18.0 * (n_pts - 2)
                trunk_x = next_x

        # Edge crossings among component edges (cached per row-membership partition!)
        part_key = tuple(tuple(sorted(r)) for r in rows)
        ce_pairs = self._ce_pairs_cache.get(part_key)
        if ce_pairs is None:
            ce_pairs = [
                (a1, b1, a2, b2)
                for a1, b1, a2, b2 in self._ce_disjoint
                if row_of[b1] > row_of[a2] and row_of[b2] > row_of[a1]
            ]
            if len(self._ce_pairs_cache) < 512:
                self._ce_pairs_cache[part_key] = ce_pairs
        cross = 0
        for a1, b1, a2, b2 in ce_pairs:
            if (cx[a1] - cx[a2]) * (cx[b1] - cx[b2]) < 0.0:
                cross += 1
        return wire + 35.0 * cross

    def _can_place_in_row(self, k: str, target_t: int, rows: list[list[str]], extra_remove: str | None = None) -> bool:
        """Check strict edge direction row(user) < row(provider) and stage width fit."""
        row_of = {nk: t for t, r in enumerate(rows) for nk in r}
        for e in self.by_prov.get(k, []):
            if row_of[e["a"]] >= target_t:
                return False
        for e in self.by_user.get(k, []):
            if e["kind"] == "c" and row_of[e["b"]] <= target_t:
                return False
        cand = [nk for nk in rows[target_t] if nk != extra_remove and nk != k] + [k]
        return self._row_min_width(cand) <= self.S

    # ------------------------------------------------------------------------- Demand-aware routing channels & X alignment
    def _row_channel_spec(self, row: list[str], t: int, box_w: dict[str, float],
                          gap_pass: dict[tuple[int, int], int]) -> tuple[list[float], list[float], float, float]:
        """Allocate horizontal slack saved by narrower boxes directly into demand-aware
        inter-node routing channels so pass-through bundles stay spacious and uncluttered."""
        P = self.P
        n = len(row)
        widths = [box_w[k] + (P["stack"] if self.nodes[k]["group"] else 0.0) for k in row]
        kp_l = gap_pass.get((t, 0), 0)
        kp_r = gap_pass.get((t, n), 0)
        left_pad = max(0.0, (14.0 + kp_l * 13.0) - P["padL"]) if kp_l else 0.0
        right_pad = max(0.0, (14.0 + kp_r * 13.0) - P["padR"]) if kp_r else 0.0
        if n <= 1:
            return widths, [], left_pad, right_pad

        inner_slack = max(0.0, self.S - sum(widths) - left_pad - right_pad)
        # Demand-weighted floor per inner routing channel
        floors: list[float] = []
        weights_g: list[float] = []
        trunk_step = max(14.0, min(28.0, 4.0 + self.sep_target)) if self.sep_weight > 0.0 else 14.0
        for i in range(n - 1):
            kp = gap_pass.get((t, i + 1), 0)
            base_g = (32.0 + max(0, kp - 1) * trunk_step + 6.0) if kp else 28.0
            floors.append(base_g)
            weights_g.append(1.0 + (1.45 if self.sep_weight > 0.0 else 1.15) * kp)

        # Actively turn freed horizontal slack into wider inner routing channels (rather than outer margins)
        spread_frac = 0.76 if n >= 5 else (0.64 if n == 4 else (0.48 if n == 3 else 0.28))
        target_inner = inner_slack * spread_frac
        sum_floors = sum(floors)
        if target_inner > sum_floors:
            extra = target_inner - sum_floors
            tot_wg = sum(weights_g) or 1.0
            min_gaps = []
            for i, fl in enumerate(floors):
                kp = gap_pass.get((t, i + 1), 0)
                cap_g = (190.0 if (kp >= 2 and self.sep_weight > 0.0) else 152.0) if kp else 112.0
                min_gaps.append(min(cap_g, fl + extra * (weights_g[i] / tot_wg)))
        else:
            min_gaps = list(floors)

        # Ensure strict feasibility within stage width S
        tot_mg = sum(min_gaps)
        if tot_mg > inner_slack and tot_mg > 1e-6:
            sc = inner_slack / tot_mg
            min_gaps = [max(P["gapMin"] * 0.85, g * sc) for g in min_gaps]
        return widths, min_gaps, left_pad, right_pad

    def _optimize_row_x_positions(self, state: dict, rounds: int = 3) -> dict[str, float]:
        """Compute optimal continuous horizontal positions xPos[k] using constrained PAV projection
        with demand-aware routing channel floors."""
        rows = state["rows"]
        x_pos = dict(state["xPos"])
        cx_pos = dict(state["cxPos"])
        box_w = state["boxW"]
        edge_xs = state["edgeXs"]
        edge_idx = {id(e): i for i, e in enumerate(self.all_edges)}

        gap_pass: dict[tuple[int, int], int] = {}
        for t in range(1, len(rows)):
            for gi, g in enumerate(state["PG"].get(t, [])):
                gap_pass[(t, gi)] = len(g["used"])

        for _ in range(rounds):
            for t in list(range(len(rows))) + list(range(len(rows) - 1, -1, -1)):
                row = rows[t]
                if not row:
                    continue
                widths, min_gaps, left_pad, right_pad = self._row_channel_spec(row, t, box_w, gap_pass)
                targets = []
                weights = []
                for idx_i, k in enumerate(row):
                    # Pull box center toward its connected providers (at t+1) and users (at t-1)
                    num = 0.0
                    den = 0.0
                    for e in self.by_user.get(k, []):
                        ei = edge_idx[id(e)]
                        w_e = 0.45 if e["kind"] == "f" else 1.4
                        tx = edge_xs[ei].get(t + 1, cx_pos[e["b"]])
                        num += w_e * tx
                        den += w_e
                    for e in self.by_prov.get(k, []):
                        ei = edge_idx[id(e)]
                        w_e = 1.6
                        tx = edge_xs[ei].get(t - 1, cx_pos[e["a"]])
                        num += w_e * tx
                        den += w_e
                    # Gentle centering regularization so isolated / unconstrained boxes stay balanced
                    reg_x = self.sx0 + self.S * ((idx_i + 0.5) / len(row))
                    reg_w = 0.08 if den > 0 else 1.0
                    tgt_cx = (num + reg_w * reg_x) / (den + reg_w)
                    targets.append(tgt_cx - 0.5 * box_w[k])
                    weights.append(max(0.2, den + reg_w))

                xs_new = project_row_x(targets, weights, widths, min_gaps, self.sx0 + left_pad, self.sx1 - right_pad)
                for k, xv in zip(row, xs_new):
                    x_pos[k] = round(xv, 1)
                    cx_pos[k] = x_pos[k] + 0.5 * box_w[k]
        return x_pos

    # ------------------------------------------------------------------------- Full iterative optimization
    def optimize(self) -> dict:
        """Run multi-pass iterative optimization (baseline iter 0 + 8 refinement iterations)."""
        t0 = time.perf_counter()
        # Iteration 0: exact baseline matching commit 2df7b8c
        # Choose baseline foundation slab order matching app.js placeSlabs
        base_f = list(self.F_order)
        if len(base_f) == 2:
            s0 = self.build_state(self.R, base_f, baseline_mode=True, compute_telemetry=True)
            s1 = self.build_state(self.R, list(reversed(base_f)), baseline_mode=True, compute_telemetry=True)
            baseline = s0 if s0["metrics"]["objective"] <= s1["metrics"]["objective"] else s1
            base_f = baseline["fOrder"]
        else:
            baseline = self.build_state(self.R, base_f, baseline_mode=True, compute_telemetry=True)

        initial_order = [list(r) for r in baseline["rows"]]
        initial_metrics = dict(baseline["metrics"])
        history = [{"iter": 0, "stage": "baseline", **initial_metrics}]

        cur_rows = [list(r) for r in baseline["rows"]]
        cur_f = list(base_f)
        box_x: dict[str, float] | None = None
        gutter_pref: dict[tuple[str, int], float] = {}
        inport_x: dict[str, float] = {}
        outport_shift: dict[str, float] = {}
        spine_params: dict[tuple[str, int, int], tuple] = {}
        trib_params: dict[tuple[str, int, int, int], tuple] = {}
        gap_h_extra: dict[int, float] = {}

        best_cfg = ([list(r) for r in cur_rows], list(cur_f)), {}
        best_state = self.build_state(cur_rows, cur_f)
        if best_state["metrics"]["collisions"] > 0:
            best_state = baseline
            best_cfg = ([list(r) for r in self.R], list(base_f)), {"baseline_mode": True}

        def accept(cand_state: dict, cfg_args=None, cfg_kw=None) -> bool:
            nonlocal best_state, best_cfg
            cm = cand_state["metrics"]
            bm = best_state["metrics"]
            if cm["collisions"] > bm["collisions"]:
                return False
            if cm["collisions"] < bm["collisions"] or cm["objective"] < bm["objective"] - 1e-3:
                best_state = cand_state
                if cfg_args is not None:
                    best_cfg = (cfg_args, cfg_kw or {})
                return True
            return False

        # ---- Iteration 1: Legal intra-tier row moves & cross-row swaps (same band) ----
        # Groups rows sharing the same tier band (e.g. Building blocks rows 3 & 4, IP rows 0 & 1)
        band_rows: dict[int, list[int]] = {}
        for t, b in enumerate(self.band):
            band_rows.setdefault(b, []).append(t)

        proxy_best = self._fast_order_cost(cur_rows, cur_f)
        for _pass in range(4):
            improved = False
            for b_id, r_indices in band_rows.items():
                if len(r_indices) < 2:
                    continue
                for r1 in r_indices:
                    for r2 in r_indices:
                        if r1 == r2:
                            continue
                        # Cross-row swaps between r1 and r2
                        for i in range(len(cur_rows[r1])):
                            for j in range(len(cur_rows[r2])):
                                u, v = cur_rows[r1][i], cur_rows[r2][j]
                                if not (self._can_place_in_row(u, r2, cur_rows, v) and
                                        self._can_place_in_row(v, r1, cur_rows, u)):
                                    continue
                                cur_rows[r1][i], cur_rows[r2][j] = v, u
                                c = self._fast_order_cost(cur_rows, cur_f)
                                if c < proxy_best - 0.5:
                                    proxy_best = c
                                    improved = True
                                else:
                                    cur_rows[r1][i], cur_rows[r2][j] = u, v
                        # Single-block legal moves from r1 to r2
                        if len(cur_rows[r1]) > 1:
                            for i in range(len(cur_rows[r1]) - 1, -1, -1):
                                u = cur_rows[r1][i]
                                if not self._can_place_in_row(u, r2, cur_rows):
                                    continue
                                cur_rows[r1].pop(i)
                                best_pos = -1
                                for pos in range(len(cur_rows[r2]) + 1):
                                    cur_rows[r2].insert(pos, u)
                                    c = self._fast_order_cost(cur_rows, cur_f)
                                    cur_rows[r2].pop(pos)
                                    if c < proxy_best - 0.5:
                                        proxy_best = c
                                        best_pos = pos
                                if best_pos >= 0:
                                    cur_rows[r2].insert(best_pos, u)
                                    improved = True
                                else:
                                    cur_rows[r1].insert(i, u)
            if not improved:
                break

        st1 = self.build_state(cur_rows, cur_f)
        if not accept(st1):
            cur_rows = [list(r) for r in best_state["rows"]]
        # Also test balancing any lopsided non-bottom multi-row tier (e.g. TIER 2 1+7 -> 4+4) directly under true J
        for b_id, r_indices in band_rows.items():
            if len(r_indices) != 2 or b_id == self.max_tier_lv:
                continue
            r_top, r_bot = r_indices[0], r_indices[1]
            if len(cur_rows[r_bot]) - len(cur_rows[r_top]) >= 3:
                bal_rows = [list(r) for r in cur_rows]
                # Move highest in-degree (from above) legal blocks up to balance the two sub-rows
                in_deg_top = {k: sum(1 for e in self.by_prov.get(k, []) if e["a"] not in set(bal_rows[r_top] + bal_rows[r_bot]))
                              for k in bal_rows[r_bot]}
                movable = [k for k in sorted(bal_rows[r_bot], key=lambda x: (-in_deg_top.get(x, 0), self.nodes[x]["ord"]))
                           if self._can_place_in_row(k, r_top, bal_rows)]
                need_mv = (len(bal_rows[r_bot]) - len(bal_rows[r_top])) // 2
                for k in movable[:need_mv]:
                    bal_rows[r_bot].remove(k)
                    bal_rows[r_top].append(k)
                if len(bal_rows[r_top]) > len(cur_rows[r_top]):
                    st_bal = self.build_state(bal_rows, cur_f)
                    if accept(st_bal):
                        cur_rows = [list(r) for r in bal_rows]
        history.append({"iter": 1, "stage": "intra-tier row moves", **best_state["metrics"]})

        # ---- Iteration 2: Unconstrained intra-tier ordering (exhaustive small rows + multi-start swaps/relocations) ----
        import itertools

        def search_orders(seed_rows: list[list[str]], seed_f: list[str], rng_seed: int):
            rs = [list(r) for r in seed_rows]
            fs = list(seed_f)
            if rng_seed > 0:
                rng = random.Random(rng_seed)
                for r in rs:
                    rng.shuffle(r)
            pc = self._fast_order_cost(rs, fs)
            for _ in range(3 if len(self.nodes) >= 18 else 5):
                moved = False
                # Foundation order
                if 2 <= len(fs) <= 4:
                    best_fo = fs
                    for perm in itertools.permutations(fs):
                        c = self._fast_order_cost(rs, list(perm))
                        if c < pc - 0.1:
                            pc = c
                            best_fo = list(perm)
                            moved = True
                    fs = best_fo
                # Top-down & bottom-up row sweeps
                for t in list(range(len(rs))) + list(range(len(rs) - 1, -1, -1)):
                    row = rs[t]
                    n = len(row)
                    if n <= 1:
                        continue
                    if n <= 4:
                        best_r = row
                        for perm in itertools.permutations(row):
                            rs[t] = list(perm)
                            c = self._fast_order_cost(rs, fs)
                            if c < pc - 0.1:
                                pc = c
                                best_r = list(perm)
                                moved = True
                        rs[t] = best_r
                    else:
                        # Any-pair swap
                        for i in range(n):
                            for j in range(i + 1, n):
                                row[i], row[j] = row[j], row[i]
                                c = self._fast_order_cost(rs, fs)
                                if c < pc - 0.1:
                                    pc = c
                                    moved = True
                                else:
                                    row[i], row[j] = row[j], row[i]
                        # Single-block relocation (insert i at j)
                        for i in range(n):
                            u = row.pop(i)
                            best_j = i
                            for j in range(n):
                                row.insert(j, u)
                                c = self._fast_order_cost(rs, fs)
                                row.pop(j)
                                if c < pc - 0.1:
                                    pc = c
                                    best_j = j
                                    moved = True
                            row.insert(best_j, u)
                        # 2-opt segment reversals
                        for i in range(n):
                            for j in range(i + 2, n):
                                row[i : j + 1] = reversed(row[i : j + 1])
                                c = self._fast_order_cost(rs, fs)
                                if c < pc - 0.1:
                                    pc = c
                                    moved = True
                                else:
                                    row[i : j + 1] = reversed(row[i : j + 1])
                if not moved:
                    break
            return pc, rs, fs

        n_restarts = 2 if len(self.nodes) >= 18 else 5
        candidates = []
        # Multi-start: deterministic current order + shuffled restarts
        for sd in range(n_restarts):
            pc, rs_c, fs_c = search_orders(cur_rows, cur_f, sd)
            key_c = (tuple(tuple(r) for r in rs_c), tuple(fs_c))
            if not any(k == key_c for _, k, _, _ in candidates):
                candidates.append((pc, key_c, rs_c, fs_c))
        candidates.sort(key=lambda x: x[0])

        # Evaluate top distinct orderings with the FULL true spline builder!
        for _, _, rs_c, fs_c in candidates[: (2 if len(self.nodes) >= 18 else 4)]:
            st_c = self.build_state(rs_c, fs_c)
            if accept(st_c):
                cur_rows = [list(r) for r in rs_c]
                cur_f = list(fs_c)
        history.append({"iter": 2, "stage": "intra-tier reordering", **best_state["metrics"]})

        # ---- Iteration 3: Direct spline-evaluated intra-tier swap + cross-row polish ----
        # Verify promising intra-row & cross-row swaps directly on the EXACT Bézier objective!
        dense_graph = len(self.nodes) >= 18
        swap_tol = 90.0 if dense_graph else 450.0
        base_proxy = self._fast_order_cost(cur_rows, cur_f)
        for t in range(len(cur_rows)):
            row = cur_rows[t]
            n = len(row)
            if n < 2:
                continue
            for i in range(n):
                for j in range(i + 1, n):
                    row[i], row[j] = row[j], row[i]
                    if (not dense_graph and j == i + 1) or self._fast_order_cost(cur_rows, cur_f) <= base_proxy + swap_tol:
                        st_c = self.build_state(cur_rows, cur_f)
                        if accept(st_c):
                            base_proxy = self._fast_order_cost(cur_rows, cur_f)
                            continue
                    row[i], row[j] = row[j], row[i]
        # Re-check legal cross-row swaps inside multi-row bands directly on exact spline objective
        for b_id, r_indices in band_rows.items():
            if len(r_indices) < 2:
                continue
            for r1, r2 in itertools.combinations(r_indices, 2):
                for i in range(len(cur_rows[r1])):
                    for j in range(len(cur_rows[r2])):
                        u, v = cur_rows[r1][i], cur_rows[r2][j]
                        if not (self._can_place_in_row(u, r2, cur_rows, v) and
                                self._can_place_in_row(v, r1, cur_rows, u)):
                            continue
                        cur_rows[r1][i], cur_rows[r2][j] = v, u
                        if self._fast_order_cost(cur_rows, cur_f) <= base_proxy + swap_tol:
                            st_c = self.build_state(cur_rows, cur_f)
                            if accept(st_c):
                                base_proxy = self._fast_order_cost(cur_rows, cur_f)
                                continue
                        cur_rows[r1][i], cur_rows[r2][j] = u, v
        history.append({"iter": 3, "stage": "exact spline swap polish", **best_state["metrics"]})

        # ---- Iteration 4: Continuous horizontal box placement (PAV projection + coordinate descent) ----
        # Always enforce demand-aware routing channels first, then refine box positions within those spacious bounds
        cand_x = self._optimize_row_x_positions(best_state, rounds=4)
        st_x = self.build_state(cur_rows, cur_f, box_x=cand_x)
        if st_x["metrics"]["collisions"] == 0:
            box_x = dict(cand_x)
            best_state = st_x
            # Re-project once against the updated gutter trunk counts for even cleaner channel allocation
            cand_x2 = self._optimize_row_x_positions(best_state, rounds=3)
            st_x2 = self.build_state(cur_rows, cur_f, box_x=cand_x2)
            if accept(st_x2):
                box_x = dict(cand_x2)
        else:
            box_x = dict(best_state["xPos"])

        def cur_row_channel_floors(relax_empty: bool = False) -> tuple[dict[tuple[int, int], float], dict[int, tuple[float, float]]]:
            gp: dict[tuple[int, int], int] = {}
            for rt in range(1, len(cur_rows)):
                for gi, g in enumerate(best_state["PG"].get(rt, [])):
                    gp[(rt, gi)] = len(g["used"])
            floors_m: dict[tuple[int, int], float] = {}
            pads_m: dict[int, tuple[float, float]] = {}
            for rt, r_row in enumerate(cur_rows):
                _, mgs, lp, rp = self._row_channel_spec(r_row, rt, best_state["boxW"], gp)
                pads_m[rt] = (lp, rp)
                for gi, mg in enumerate(mgs):
                    kp = gp.get((rt, gi + 1), 0)
                    if relax_empty and self.sep_weight > 0.0:
                        # Allow boxes to slide into uncrowded gaps to widen busy channels
                        floors_m[(rt, gi)] = min(mg, 22.0) if kp == 0 else min(mg, 26.0 + max(0, kp - 1) * 12.0)
                    else:
                        floors_m[(rt, gi)] = mg
            return floors_m, pads_m

        # Direct coordinate descent on individual box X positions while preserving demand-aware routing channels
        st_off = self.P["stack"]
        for step in ((20.0,) if dense_graph else (24.0, 9.0)):
            ch_floors, ch_pads = cur_row_channel_floors(relax_empty=True)
            for t, row in enumerate(cur_rows):
                lp_t, rp_t = ch_pads[t]
                for idx_i, k in enumerate(row):
                    w_k = best_state["boxW"][k] + (st_off if self.nodes[k]["group"] else 0.0)
                    g_left = ch_floors.get((t, idx_i - 1), 28.0) if idx_i > 0 else 0.0
                    g_right = ch_floors.get((t, idx_i), 28.0) if idx_i < len(row) - 1 else 0.0
                    lo_k = (self.sx0 + lp_t) if idx_i == 0 else (
                        box_x[row[idx_i - 1]] + best_state["boxW"][row[idx_i - 1]]
                        + (st_off if self.nodes[row[idx_i - 1]]["group"] else 0.0) + g_left
                    )
                    hi_k = (self.sx1 - rp_t - w_k) if idx_i == len(row) - 1 else (box_x[row[idx_i + 1]] - w_k - g_right)
                    if hi_k <= lo_k + 1.0:
                        continue
                    orig = box_x[k]
                    for delta in (-step, step):
                        nx = round(max(lo_k, min(hi_k, orig + delta)), 1)
                        if abs(nx - orig) < 0.5:
                            continue
                        box_x[k] = nx
                        st_c = self.build_state(cur_rows, cur_f, box_x=box_x)
                        if accept(st_c):
                            orig = nx
                            break
                        box_x[k] = orig
        history.append({"iter": 4, "stage": "continuous box alignment", **best_state["metrics"]})

        # ---- Iteration 5: Provider in-port & box out-port cluster placement ----
        # Only store overrides when they strictly improve the true Bézier objective
        row_of = best_state["rowOf"]
        for pk in list(cur_f) + [k for k in self.nodes if k in self.by_prov]:
            es = self.by_prov.get(pk)
            if not es:
                continue
            tb = row_of[pk]
            cur_px = best_state["edgeXs"][es[0]["idx"]][tb]
            had_key = pk in inport_x
            prev_val = inport_x.get(pk)
            if pk in self.by_f:
                lo_p = best_state["xPos"][pk] + 24.0
                hi_p = best_state["xPos"][pk] + best_state["boxW"][pk] - 24.0
                # Try direct user-weighted barycenter + coarse/fine steps
                aim_xs = [best_state["edgeXs"][e["idx"]].get(tb - 1, best_state["cxPos"][e["a"]]) for e in es]
                bary = sum(aim_xs) / len(aim_xs)
                probes_p = ([bary, cur_px - 50.0, cur_px + 50.0, cur_px - 20.0, cur_px + 20.0]
                            if self.sep_weight > 0.0
                            else [bary, cur_px - 45.0, cur_px + 45.0, cur_px - 18.0, cur_px + 18.0])
            else:
                lim = min(18.0, best_state["boxW"][pk] * 0.20) if self.sep_weight > 0.0 else min(12.0, best_state["boxW"][pk] * 0.12)
                lo_p = best_state["cxPos"][pk] - lim
                hi_p = best_state["cxPos"][pk] + lim
                if dense_graph:
                    probes_p = [cur_px - 16.0, cur_px + 16.0] if self.sep_weight > 0.0 else [cur_px - 9.0, cur_px + 9.0]
                else:
                    probes_p = ([cur_px - 18.0, cur_px + 18.0, cur_px - 9.0, cur_px + 9.0]
                                if self.sep_weight > 0.0
                                else [cur_px - 9.0, cur_px + 9.0])
            accepted_any = False
            for px in probes_p:
                nx = round(max(lo_p, min(hi_p, px)), 1)
                if abs(nx - cur_px) < 0.5:
                    continue
                inport_x[pk] = nx
                st_c = self.build_state(cur_rows, cur_f, box_x=box_x,
                                        inport_x=inport_x, outport_shift=outport_shift)
                if accept(st_c):
                    cur_px = nx
                    accepted_any = True
                elif accepted_any:
                    inport_x[pk] = cur_px
                elif had_key:
                    inport_x[pk] = prev_val
                else:
                    inport_x.pop(pk, None)

        # Optimize out-port cluster horizontal shift on boxes with <= 4 outgoing edges
        max_out_k = 4 if self.sep_weight > 0.0 else 3
        out_deltas = (-16.0, 16.0) if self.sep_weight > 0.0 else (-14.0, 14.0)
        for k in self.nodes:
            outs = self.by_user.get(k, [])
            if not outs or len(outs) > max_out_k:
                continue
            cur_s = 0.0
            for delta in out_deltas:
                ns = round(cur_s + delta, 1)
                outport_shift[k] = ns
                st_c = self.build_state(cur_rows, cur_f, box_x=box_x,
                                        inport_x=inport_x, outport_shift=outport_shift)
                if accept(st_c):
                    cur_s = ns
                    continue
                if cur_s == 0.0:
                    outport_shift.pop(k, None)
                else:
                    outport_shift[k] = cur_s
        history.append({"iter": 5, "stage": "port placement", **best_state["metrics"]})

        # ---- Iteration 6: Multi-tier gutter selection, continuous gutter X & adaptive gap height ----
        # Test alternate nearest gaps + local shifts, keeping overrides only on strict improvement
        row_of = best_state["rowOf"]
        for pk, es in self.by_prov.items():
            ta = min(row_of[e["a"]] for e in es)
            tb = row_of[pk]
            for t in range(ta + 1, tb):
                active = [e for e in es if row_of[e["a"]] < t]
                if not active:
                    continue
                cur_gx = best_state["edgeXs"][active[0]["idx"]][t]
                gaps = best_state["PG"].get(t, [])
                # Test the 2 nearest alternate gaps + local shifts
                gap_centers = sorted(
                    (0.5 * (g["l"] + g["r"]) for g in gaps if g["r"] >= g["l"] + 2.0),
                    key=lambda cx_: abs(cx_ - cur_gx),
                )
                probes = [c for c in gap_centers if abs(c - cur_gx) > 12.0][: (1 if dense_graph else 2)]
                if self.sep_weight > 0.0:
                    probes += ([cur_gx - 18.0, cur_gx + 18.0] if dense_graph
                               else [cur_gx - 22.0, cur_gx + 22.0, cur_gx - 10.0, cur_gx + 10.0])
                else:
                    probes += [cur_gx - 14.0, cur_gx + 14.0]
                accepted_g = False
                for px in probes:
                    gutter_pref[(pk, t)] = round(px, 1)
                    st_c = self.build_state(cur_rows, cur_f, box_x=box_x, gutter_pref=gutter_pref,
                                            inport_x=inport_x, outport_shift=outport_shift,
                                            gap_h_extra=gap_h_extra)
                    if accept(st_c):
                        cur_gx = gutter_pref[(pk, t)]
                        accepted_g = True
                    elif accepted_g:
                        gutter_pref[(pk, t)] = cur_gx
                    else:
                        gutter_pref.pop((pk, t), None)

        # Adapt cluttered gap heights directly under J for smoothness and trace separation
        # (keep clean low-clutter gaps — TIER 1 sub-rows and TIER 1->TIER 0 — compact)
        n_gaps = len(best_state["gapH"])
        fl_idx = len(cur_rows)
        for t_g in range(n_gaps):
            if t_g + 1 == fl_idx:
                continue
            if self.band[t_g] == self.band[t_g + 1] == self.max_tier_lv:
                continue
            nl_g = best_state["gapTracks"][t_g]
            if nl_g <= 5:
                continue
            cands_ex = (10.0, 22.0, 34.0, 44.0) if nl_g >= 10 else (8.0, 16.0, 24.0)
            best_ex = gap_h_extra.get(t_g, 0.0)
            for cand_ex in cands_ex:
                gap_h_extra[t_g] = cand_ex
                st_c = self.build_state(cur_rows, cur_f, box_x=box_x, gutter_pref=gutter_pref,
                                        inport_x=inport_x, outport_shift=outport_shift,
                                        gap_h_extra=gap_h_extra)
                if accept(st_c):
                    best_ex = cand_ex
            if best_ex > 0.0:
                gap_h_extra[t_g] = best_ex
            else:
                gap_h_extra.pop(t_g, None)
        history.append({"iter": 6, "stage": "gutter & gap routing", **best_state["metrics"]})

        # ---- Iteration 7: Direct Neighbor-Aware Cubic-Bézier Spine & Tributary Merge-Junction Optimization ----
        cand_sp = dict(spine_params)
        cand_tr = dict(trib_params)
        self._optimize_local_splines(best_state, cand_sp, cand_tr)
        st_sp = self.build_state(cur_rows, cur_f, box_x=box_x, gutter_pref=gutter_pref,
                                 inport_x=inport_x, outport_shift=outport_shift,
                                 spine_params=cand_sp, trib_params=cand_tr,
                                 gap_h_extra=gap_h_extra)
        if accept(st_sp):
            spine_params = cand_sp
            trib_params = cand_tr
        else:
            # Apply per-gap, then per-provider fallback so one crowded pair never blocks smooth improvements
            for t_g in range(n_gaps):
                sp_g = dict(spine_params)
                tr_g = dict(trib_params)
                for k_s, v_s in cand_sp.items():
                    if k_s[1] == t_g:
                        sp_g[k_s] = v_s
                for k_t, v_t in cand_tr.items():
                    if k_t[1] == t_g:
                        tr_g[k_t] = v_t
                st_g = self.build_state(cur_rows, cur_f, box_x=box_x, gutter_pref=gutter_pref,
                                        inport_x=inport_x, outport_shift=outport_shift,
                                        spine_params=sp_g, trib_params=tr_g,
                                        gap_h_extra=gap_h_extra)
                if accept(st_g):
                    spine_params = sp_g
                    trib_params = tr_g
                else:
                    pks_g = sorted({k_s[0] for k_s in cand_sp if k_s[1] == t_g}
                                   | {k_t[0] for k_t in cand_tr if k_t[1] == t_g})
                    for pk_g in pks_g:
                        sp_p = dict(spine_params)
                        tr_p = dict(trib_params)
                        for k_s, v_s in cand_sp.items():
                            if k_s[0] == pk_g and k_s[1] == t_g:
                                sp_p[k_s] = v_s
                        for k_t, v_t in cand_tr.items():
                            if k_t[0] == pk_g and k_t[1] == t_g:
                                tr_p[k_t] = v_t
                        st_p = self.build_state(cur_rows, cur_f, box_x=box_x, gutter_pref=gutter_pref,
                                                inport_x=inport_x, outport_shift=outport_shift,
                                                spine_params=sp_p, trib_params=tr_p,
                                                gap_h_extra=gap_h_extra)
                        if accept(st_p):
                            spine_params = sp_p
                            trib_params = tr_p
        history.append({"iter": 7, "stage": "spline & junction refinement", **best_state["metrics"]})

        # ---- Iteration 8: Final coupled box + gap + spline co-adaptation ----
        ch_floors8, ch_pads8 = cur_row_channel_floors(relax_empty=True)
        for t, row in enumerate(cur_rows):
            lp_t, rp_t = ch_pads8[t]
            for idx_i, k in enumerate(row):
                if k not in self.by_user and k not in self.by_prov:
                    continue
                w_k = best_state["boxW"][k] + (st_off if self.nodes[k]["group"] else 0.0)
                g_left = ch_floors8.get((t, idx_i - 1), 28.0) if idx_i > 0 else 0.0
                g_right = ch_floors8.get((t, idx_i), 28.0) if idx_i < len(row) - 1 else 0.0
                lo_k = (self.sx0 + lp_t) if idx_i == 0 else (
                    box_x[row[idx_i - 1]] + best_state["boxW"][row[idx_i - 1]]
                    + (st_off if self.nodes[row[idx_i - 1]]["group"] else 0.0) + g_left
                )
                hi_k = (self.sx1 - rp_t - w_k) if idx_i == len(row) - 1 else (box_x[row[idx_i + 1]] - w_k - g_right)
                if hi_k <= lo_k + 1.0:
                    continue
                orig = box_x[k]
                for delta in (-7.0, 7.0):
                    nx = round(max(lo_k, min(hi_k, orig + delta)), 1)
                    if abs(nx - orig) < 0.5:
                        continue
                    box_x[k] = nx
                    st_c = self.build_state(cur_rows, cur_f, box_x=box_x, gutter_pref=gutter_pref,
                                            inport_x=inport_x, outport_shift=outport_shift,
                                            spine_params=spine_params, trib_params=trib_params,
                                            gap_h_extra=gap_h_extra)
                    if accept(st_c):
                        orig = nx
                        break
                    box_x[k] = orig
        # Final local spline polish after box micro-nudges (1 pass is enough after Iter 7)
        cand_sp2 = dict(spine_params)
        cand_tr2 = dict(trib_params)
        self._optimize_local_splines(best_state, cand_sp2, cand_tr2, n_passes=1)
        st_fin = self.build_state(cur_rows, cur_f, box_x=box_x, gutter_pref=gutter_pref,
                                  inport_x=inport_x, outport_shift=outport_shift,
                                  spine_params=cand_sp2, trib_params=cand_tr2,
                                  gap_h_extra=gap_h_extra)
        if accept(st_fin):
            spine_params = cand_sp2
            trib_params = cand_tr2
        history.append({"iter": 8, "stage": "coupled final polish", **best_state["metrics"]})

        # Final SVG emission + exact separation telemetry (zero drift!)
        final_state = self.build_state(cur_rows, cur_f, box_x=box_x, gutter_pref=gutter_pref,
                                       inport_x=inport_x, outport_shift=outport_shift,
                                       spine_params=spine_params, trib_params=trib_params,
                                       gap_h_extra=gap_h_extra,
                                       emit_svg=True, compute_telemetry=True)
        if final_state["metrics"]["collisions"] > 0:
            final_state = self.build_state(cur_rows, cur_f, box_x=box_x, gutter_pref=gutter_pref,
                                           inport_x=inport_x, outport_shift=outport_shift,
                                           gap_h_extra=gap_h_extra,
                                           emit_svg=True, compute_telemetry=True)
        best_state = final_state
        history[-1] = {"iter": 8, "stage": "coupled final polish", **best_state["metrics"]}

        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        final_m = best_state["metrics"]
        assert final_m["collisions"] == 0, f"Box collision remained in {self.label}: {final_m['collisions']}"

        # Verify strict downward edge direction on final layout
        f_row_of = best_state["rowOf"]
        for e in self.all_edges:
            assert f_row_of[e["a"]] < f_row_of[e["b"]], f"Upward edge {e['a']}->{e['b']} in {self.label}"

        # Assemble compact JSON payload for frontend O(1) rendering
        rows_json = []
        for t, row in enumerate(best_state["rows"]):
            rows_json.append({
                "band": self.band[t],
                "y": round(best_state["rowTop"][t], 1),
                "h": round(best_state["nodeH"][t], 1),
                "nodes": [
                    {
                        "key": k,
                        "x": round(best_state["xPos"][k], 1),
                        "w": round(best_state["boxW"][k], 1),
                        "cx": round(best_state["cxPos"][k], 1),
                    }
                    for k in row
                ],
            })
        slabs_json = [
            {
                "key": fk,
                "x": round(best_state["xPos"][fk], 1),
                "w": round(best_state["boxW"][fk], 1),
                "cx": round(best_state["cxPos"][fk], 1),
            }
            for fk in best_state["fOrder"]
        ]

        telemetry = {
            "label": self.label,
            "sep_weight": self.sep_weight,
            "sep_target": self.sep_target,
            "iters": len(history) - 1,
            "elapsed_ms": elapsed_ms,
            "initial_length": initial_metrics["length"],
            "final_length": final_m["length"],
            "length_delta_pct": round(100.0 * (final_m["length"] - initial_metrics["length"]) / max(1.0, initial_metrics["length"]), 2),
            "initial_bending_energy": initial_metrics["bending_energy"],
            "final_bending_energy": final_m["bending_energy"],
            "initial_max_curvature": initial_metrics["max_curvature"],
            "final_max_curvature": final_m["max_curvature"],
            "initial_sharpness": initial_metrics["sharpness"],
            "final_sharpness": final_m["sharpness"],
            "sharpness_delta_pct": round(100.0 * (final_m["sharpness"] - initial_metrics["sharpness"]) / max(1e-6, initial_metrics["sharpness"]), 2),
            "initial_crossings": initial_metrics["crossings"],
            "final_crossings": final_m["crossings"],
            "initial_sep_pen": initial_metrics.get("sep_pen", 0.0),
            "final_sep_pen": final_m.get("sep_pen", 0.0),
            "initial_min_clear": initial_metrics.get("min_clear", 99.9),
            "final_min_clear": final_m.get("min_clear", 99.9),
            "initial_p10_clear": initial_metrics.get("p10_clear", 99.9),
            "final_p10_clear": final_m.get("p10_clear", 99.9),
            "initial_mean_clear": initial_metrics.get("mean_clear", 99.9),
            "final_mean_clear": final_m.get("mean_clear", 99.9),
            "initial_crowded_pct": initial_metrics.get("crowded_pct", 0.0),
            "final_crowded_pct": final_m.get("crowded_pct", 0.0),
            "final_crowded_10_pct": final_m.get("crowded_10_pct", 0.0),
            "collisions": final_m["collisions"],
            "initial_order": initial_order,
            "final_order": [list(r) for r in best_state["rows"]],
            "history": history,
        }

        return {
            "W": self.W,
            "H": best_state["H"],
            "gut": self.P["gut"],
            "padL": self.P["padL"],
            "padR": self.P["padR"],
            "L": self.L,
            "maxTierLv": self.max_tier_lv,
            "band": list(self.band),
            "rowTop": [round(v, 1) for v in best_state["rowTop"]],
            "nodeH": [round(v, 1) for v in best_state["nodeH"]],
            "gapH": [round(v, 1) for v in best_state["gapH"]],
            "slabH": round(self.slabH, 1),
            "rows": rows_json,
            "slabs": slabs_json,
            "trunks": best_state["trunks"],
            "edges": best_state["edges"],
            "metrics": telemetry,
        }

    def _optimize_local_splines(self, state: dict, spine_params: dict, trib_params: dict,
                                n_passes: int | None = None):
        """Directly optimize every spine's Bézier handles & every tributary's merge-junction (sJoin, d1, d2)
        minimizing L + W_SHARP * (B + 15*K_max) + sep_weight * local_sep_pen with strict y'>0 and 0 box collisions.
        Uses 2 Gauss-Seidel passes per gap when sep_weight > 0 so neighboring traces mutually separate."""
        P = self.P
        rows = state["rows"]
        RL = len(rows) - 1
        FL = RL + 1
        tiers = RL + 1 + (1 if state["fOrder"] else 0)
        n_gaps = max(0, tiers - 1)
        row_of = state["rowOf"]
        node_h = state["nodeH"]
        row_top = state["rowTop"]
        edge_xs = state["edgeXs"]
        edge_idx = {id(e): i for i, e in enumerate(self.all_edges)}
        x_pos = state["xPos"]
        box_w = state["boxW"]
        sep_w = self.sep_weight
        sep_t = self.sep_target

        st_off = P["stack"]
        all_boxes = []
        for t, row in enumerate(rows):
            for k in row:
                st = st_off if self.nodes[k]["group"] else 0.0
                all_boxes.append((k, t, x_pos[k], row_top[t], x_pos[k] + box_w[k] + st, row_top[t] + node_h[t] + st))
        for fk in state["fOrder"]:
            all_boxes.append((fk, FL, x_pos[fk], row_top[FL], x_pos[fk] + box_w[fk], row_top[FL] + self.slabH + P["depth"]))

        def row_h_fn(t: int) -> float:
            return node_h[t] + (st_off if any(self.nodes[k]["group"] for k in rows[t]) else 0.0)

        boxes_by_gap = [[b for b in all_boxes if b[1] in (tg, tg + 1)] for tg in range(n_gaps)]

        def collides(cubics, t_gap: int) -> bool:
            near_boxes = boxes_by_gap[t_gap]
            n_c = len(cubics)
            for ci, c in enumerate(cubics):
                p0, p1, p2, p3 = c
                xlo = min(p0[0], p1[0], p2[0], p3[0]) - 4.0
                xhi = max(p0[0], p1[0], p2[0], p3[0]) + 4.0
                ylo = min(p0[1], p1[1], p2[1], p3[1]) - 1.5
                yhi = max(p0[1], p1[1], p2[1], p3[1]) + 1.5
                cand = [b for b in near_boxes if b[4] > xlo and b[2] < xhi and b[5] > ylo and b[3] < yhi]
                if not cand:
                    continue
                p0x, p0y = p0
                p1x, p1y = p1
                p2x, p2y = p2
                p3x, p3y = p3
                si_lo = 2 if ci == 0 else 1
                si_hi = 15 if ci == n_c - 1 else 16
                for si in range(si_lo, si_hi):
                    tt = si * 0.0625
                    mt = 1.0 - tt
                    mt2 = mt * mt
                    t2 = tt * tt
                    px = mt2 * mt * p0x + 3.0 * mt2 * tt * p1x + 3.0 * mt * t2 * p2x + t2 * tt * p3x
                    py = mt2 * mt * p0y + 3.0 * mt2 * tt * p1y + 3.0 * mt * t2 * p2y + t2 * tt * p3y
                    for _, _, bx0, by0, bx1, by1 in cand:
                        if bx0 - 4.0 < px < bx1 + 4.0 and by0 - 1.5 < py < by1 + 1.5:
                            return True
            return False

        # Collect per-gap tasks & initial neighbor geometry for neighbor-aware separation optimization
        gap_tasks: list[list[dict]] = [[] for _ in range(n_gaps)]
        gap_geom: list[dict[tuple, tuple]] = [{} for _ in range(n_gaps)]

        for pk, es in self.by_prov.items():
            is_f = pk in self.by_f
            t_min = min(row_of[e["a"]] for e in es)
            tb = row_of[pk]
            ye = row_top[tb]
            tip_y = ye - 2.2
            sw_end = sw_of(len(es), is_f)
            ah_h = max(7.5, sw_end * 1.35 + 4.5)
            notch = min(2.2, ah_h * 0.24)

            for t in range(t_min, tb):
                cont = [e for e in es if row_of[e["a"]] < t]
                fresh = [e for e in es if row_of[e["a"]] == t]
                gap_top = row_top[t] + row_h_fn(t)
                raw = []
                if cont:
                    raw.append({"x": edge_xs[edge_idx[id(cont[0])]][t], "yTop": gap_top, "w": len(cont)})
                for e in fresh:
                    ak = e["a"]
                    y0 = row_top[t] + node_h[t] + (st_off if self.nodes[ak]["group"] else 0.0)
                    raw.append({"x": edge_xs[edge_idx[id(e)]][t], "yTop": y0, "w": 1})
                streams = []
                for u_item in raw:
                    ex_m = next((q for q in streams if abs(q["x"] - u_item["x"]) < 0.5), None)
                    if ex_m:
                        ex_m["w"] += u_item["w"]
                        ex_m["yTop"] = min(ex_m["yTop"], u_item["yTop"])
                    else:
                        streams.append(dict(u_item))
                x_down = edge_xs[edge_idx[id((cont or fresh)[0])]][t + 1]
                total_w = len(cont) + len(fresh)
                w_tot = sw_of(total_w, is_f)
                is_final = (t + 1 == tb)
                y_bot = (tip_y - ah_h + notch + 0.6) if is_final else (row_top[t + 1] + 0.4)

                # Record static vertical drops so neighboring curves actively dodge them
                if len(streams) == 1 and abs(streams[0]["x"] - x_down) <= 0.5:
                    if sep_w > 0.0:
                        st0 = streams[0]
                        w0_v = sw_of(st0["w"], is_f)
                        if y_bot - st0["yTop"] > 4.0:
                            gap_geom[t][(pk, "vdrop")] = sample_vert_sep(x_down, st0["yTop"], y_bot, 0.5 * w0_v, 0.5 * w_tot, 5)
                    continue

                neck = min(7.5, max(3.5, (y_bot - gap_top) * 0.14)) if is_final else (3.5 if len(streams) > 1 else 0.0)
                y_merge = y_bot - neck

                seg_info = next((q for q in state["gapSegs"][t] if q["key"] == f"p:{pk}"), None)
                nl_loc = seg_info.get("local_nl", 1) if (seg_info and seg_info["lv"] is not None) else 1
                lv_loc = seg_info.get("local_lv", 0) if (seg_info and seg_info["lv"] is not None) else 0
                spread_u = min(0.46, 0.11 * (nl_loc - 1)) if sep_w > 0.0 else min(0.36, 0.10 * (nl_loc - 1))
                u_base = 0.5 if nl_loc <= 1 else 0.5 + (lv_loc / (nl_loc - 1) - 0.5) * spread_u

                left = sorted((u for u in streams if u["x"] < x_down - 0.5), key=lambda u: u["x"])
                right = sorted((u for u in streams if u["x"] > x_down + 0.5), key=lambda u: -u["x"])
                mid = [u for u in streams if abs(u["x"] - x_down) <= 0.5]
                multi_side = (bool(left) and bool(right)) or bool(mid)

                if mid and sep_w > 0.0:
                    y_top_m = min(u["yTop"] for u in mid)
                    w_m = sw_of(sum(u["w"] for u in mid), is_f)
                    if y_merge - y_top_m > 4.0:
                        gap_geom[t][(pk, "mid")] = sample_vert_sep(x_down, y_top_m, y_merge, 0.5 * w_m, 0.5 * w_m, 5)

                for side, d in ((left, 1), (right, -1)):
                    if not side:
                        continue
                    side_cnt = sum(u["w"] for u in side)
                    w_side_end = sw_of(side_cnt, is_f)
                    x_target = (x_down - d * max(0.0, 0.5 * (w_tot - w_side_end))) if multi_side else x_down
                    outer = side[0]
                    w0_s = sw_of(outer["w"], is_f)
                    adx = abs(x_target - outer["x"])

                    # Seed initial geometry in gap_geom[t] before Gauss-Seidel passes
                    if sep_w > 0.0:
                        sp_key = (pk, t, d)
                        u_def = max(0.32, u_base) if len(side) > 1 else u_base
                        if sp_key in spine_params:
                            u_p, a1, a2, b1, b2, sf, one_c = spine_params[sp_key]
                            sp0 = make_spine_param(outer["x"], outer["yTop"], x_target, y_merge, gap_top, u_p, a1, a2, b1, b2, sf, one_c)
                        elif adx < 55.0:
                            sp0 = make_spine_param(outer["x"], outer["yTop"], x_target, y_merge, gap_top,
                                                   u_def, 0.58, 0.54 if multi_side else 0.58, 1.5, 1.5, 0.35, one_cubic=True)
                        else:
                            sp0 = make_spine_param(outer["x"], outer["yTop"], x_target, y_merge, gap_top,
                                                   u_def, 0.88, 0.84 if multi_side else 0.88,
                                                   1.55, 1.55, 0.28, one_cubic=False)
                        ln0, *_ = cubic_curve_metrics(sp0, samples=6)
                        gap_geom[t][(pk, "sp", d)] = sample_cubics_sep(sp0, 0.5 * w0_s, 0.5 * w_side_end, ln0, 5)

                        for idx_u in range(1, len(side)):
                            u_st = side[idx_u]
                            w_u = sw_of(u_st["w"], is_f)
                            rem = (x_target - u_st["x"]) * d
                            tk = (pk, t, d, idx_u)
                            if tk in trib_params:
                                sj0, d1_0, d2_0 = trib_params[tk]
                            else:
                                sj0 = 1.0
                                if rem > 28.0:
                                    x_aim = u_st["x"] + d * min(rem * 0.62, max(34.0, rem * 0.42))
                                    min_drop = min(28.0, (y_merge - u_st["yTop"]) * 0.48)
                                    sj0 = find_spine_join(sp0, x_aim, u_st["yTop"] + min_drop, d)
                                d1_0, d2_0 = 0.78, 0.54
                            if sj0 >= 0.98:
                                adx_u = abs(x_target - u_st["x"])
                                tc0 = make_spine_param(u_st["x"], u_st["yTop"], x_target, y_merge, gap_top,
                                                       min(0.66, max(0.36, u_base + 0.06)),
                                                       0.64 if adx_u < 65.0 else 0.86,
                                                       0.60 if adx_u < 65.0 else 0.84,
                                                       1.50, 1.50, 0.30,
                                                       one_cubic=(adx_u < 65.0))
                            else:
                                jx, jy, jdx, jdy, *_ = eval_spline(sp0, sj0)
                                jln = math.hypot(jdx, jdy) or 1.0
                                tc0 = [make_trib_cubic(u_st["x"], u_st["yTop"], jx, jy, jdx / jln, jdy / jln, gap_top, d1_0, d2_0)]
                            tln0, *_ = cubic_curve_metrics(tc0, samples=6)
                            gap_geom[t][(pk, "tr", d, idx_u)] = sample_cubics_sep(tc0, 0.5 * w_u, 0.5 * w_u, tln0, 4)

                    gap_tasks[t].append({
                        "pk": pk, "is_f": is_f, "d": d, "side": side, "outer": outer,
                        "w0_s": w0_s, "w_side_end": w_side_end, "x_target": x_target,
                        "adx": adx, "gap_top": gap_top, "y_merge": y_merge,
                        "nl_loc": nl_loc, "u_base": u_base, "multi_side": multi_side,
                    })

        if n_passes is None:
            n_passes = 2 if sep_w > 0.0 else 1
        for t in range(n_gaps):
            tasks_t = gap_tasks[t]
            if not tasks_t:
                continue
            geom_t = gap_geom[t]
            for _pass in range(n_passes):
                for tk_info in tasks_t:
                    pk = tk_info["pk"]
                    is_f = tk_info["is_f"]
                    d = tk_info["d"]
                    side = tk_info["side"]
                    outer = tk_info["outer"]
                    w0_s = tk_info["w0_s"]
                    w_side_end = tk_info["w_side_end"]
                    x_target = tk_info["x_target"]
                    adx = tk_info["adx"]
                    gap_top = tk_info["gap_top"]
                    y_merge = tk_info["y_merge"]
                    nl_loc = tk_info["nl_loc"]
                    u_base = tk_info["u_base"]
                    multi_side = tk_info["multi_side"]

                    all_others = [g for k_g, g in geom_t.items() if k_g[0] != pk] if sep_w > 0.0 else []
                    # Pre-filter neighbors by horizontal envelope of this spine (+ margin)
                    sp_xlo = min(outer["x"], x_target) - sep_t - 10.0
                    sp_xhi = max(outer["x"], x_target) + sep_t + 10.0
                    others = [o for o in all_others if o[2] >= sp_xlo and o[0] <= sp_xhi] if all_others else []
                    hw0_sp, hw1_sp = 0.5 * w0_s, 0.5 * w_side_end

                    def eval_cand(c, mdy_min: float, hw0_: float, hw1_: float, n_p: int, nb_list=others):
                        ln, bn, mk, mdy = cubic_curve_metrics(c, samples=6)
                        if mdy <= mdy_min or collides(c, t):
                            return None, None
                        # Matches global build_state smoothness priority (W_SHARP * bn + curve_peak_pen(mk))
                        sc = ln + W_SHARP * (bn + 3.0 * mk) + curve_peak_pen(mk)
                        seg_c = None
                        if nb_list:
                            seg_c = sample_cubics_sep(c, hw0_, hw1_, ln, n_p)
                            lsep = 0.0
                            for o_seg in nb_list:
                                lsep += pair_seg_sep_pen(seg_c, o_seg, sep_t)
                            sc += sep_w * lsep
                        return sc, seg_c

                    def trib_coupling_pen(sp_c) -> float:
                        """Fast smoothness lookahead for tributaries joining this spine so spine u never
                        squashes tributaries into a tight top ceiling."""
                        if len(side) <= 1:
                            return 0.0
                        pen_tr = 0.0
                        for idx_u in range(1, len(side)):
                            u_st = side[idx_u]
                            rem_u = (x_target - u_st["x"]) * d
                            if rem_u <= 28.0:
                                continue
                            x_aim = u_st["x"] + d * min(rem_u * 0.62, max(34.0, rem_u * 0.42))
                            min_drop = min(28.0, (y_merge - u_st["yTop"]) * 0.48)
                            sj_q = find_spine_join(sp_c, x_aim, u_st["yTop"] + min_drop, d)
                            if sj_q >= 0.98:
                                continue
                            jx, jy, jdx, jdy, *_ = eval_spline(sp_c, sj_q)
                            jln = math.hypot(jdx, jdy) or 1.0
                            tc_q = [make_trib_cubic(u_st["x"], u_st["yTop"], jx, jy, jdx / jln, jdy / jln, gap_top, 0.80, 0.56)]
                            _, tbn, tmk, tmdy = cubic_curve_metrics(tc_q, samples=4)
                            if tmdy <= 0.4:
                                pen_tr += 4000.0
                            else:
                                pen_tr += 0.6 * (W_SHARP * tbn + curve_peak_pen(tmk))
                        return pen_tr

                    best_sp = None
                    best_sc = 1e18
                    best_cubics = None
                    best_seg = None
                    has_tribs = len(side) > 1
                    u_lo_sp = 0.30 if has_tribs else 0.24
                    u_hi_sp = 0.76

                    # Candidate 1-cubic curves (smooth & short for short-to-medium runs)
                    if adx < (180.0 if nl_loc <= 1 else 130.0):
                        for a1 in (0.48, 0.60, 0.74):
                            for a2 in (0.48, 0.60, 0.74):
                                c = make_spine_param(outer["x"], outer["yTop"], x_target, y_merge, gap_top,
                                                     u_base, a1, a2, 1.5, 1.5, 0.35, one_cubic=True)
                                sc, seg_c = eval_cand(c, 0.8, hw0_sp, hw1_sp, 5)
                                if sc is not None:
                                    if has_tribs:
                                        sc += trib_coupling_pen(c)
                                    if sc < best_sc:
                                        best_sc = sc
                                        best_sp = (u_base, a1, a2, 1.5, 1.5, 0.35, True)
                                        best_cubics = c
                                        best_seg = seg_c

                    # Candidate 3-cubic smooth rounded-elbow glide (ideal for wide sweeps in compact gaps!)
                    dy_sp = y_merge - outer["yTop"]
                    if dy_sp < 58.0 and adx > max(36.0, dy_sp * 2.2):
                        u_3c_set = {0.5, round(max(u_lo_sp, min(u_hi_sp, u_base)), 3)}
                        if sep_w > 0.0:
                            u_3c_set.update({0.36, 0.64})
                        for u_p in sorted(u_3c_set):
                            for asp in (1.0, 1.25):
                                c = make_spine_param(outer["x"], outer["yTop"], x_target, y_merge, gap_top,
                                                     u_p, 0.88, 0.88, asp, asp, 0.24, one_cubic=2)
                                sc, seg_c = eval_cand(c, 0.01, hw0_sp, hw1_sp, 5)
                                if sc is not None:
                                    if has_tribs:
                                        sc += trib_coupling_pen(c)
                                    if sc < best_sc:
                                        best_sc = sc
                                        best_sp = (u_p, 0.88, 0.88, asp, asp, 0.24, 2)
                                        best_cubics = c
                                        best_seg = seg_c

                    # Candidate 2-cubic curves
                    if adx >= 28.0:
                        if sep_w > 0.0:
                            # Stage 1: fast tributary-aware vertical inflection u search within smooth bounds
                            u_set = {round(max(u_lo_sp, min(u_hi_sp, u_base + du)), 3)
                                     for du in (-0.24, -0.14, -0.07, 0.0, 0.07, 0.14, 0.24)}
                            u_set.add(0.5)
                            cur_sp_p = spine_params.get((pk, t, d))
                            if cur_sp_p is not None and u_lo_sp <= cur_sp_p[0] <= u_hi_sp:
                                u_set.add(cur_sp_p[0])
                            u_best_2c = max(u_lo_sp, min(u_hi_sp, u_base))
                            best_2c_sc = 1e18
                            for u_p in sorted(u_set):
                                a_stage1 = ((0.88, 0.88), (0.74, 0.92) if u_p >= 0.5 else (0.92, 0.74))
                                for a1, a2 in a_stage1:
                                    c = make_spine_param(outer["x"], outer["yTop"], x_target, y_merge, gap_top,
                                                         u_p, a1, a2, 1.55, 1.55, 0.24, one_cubic=False)
                                    sc, seg_c = eval_cand(c, 1.0, hw0_sp, hw1_sp, 5)
                                    if sc is not None:
                                        if has_tribs:
                                            sc += trib_coupling_pen(c)
                                        if sc < best_2c_sc:
                                            best_2c_sc = sc
                                            u_best_2c = u_p
                                        if sc < best_sc:
                                            best_sc = sc
                                            best_sp = (u_p, a1, a2, 1.55, 1.55, 0.24, False)
                                            best_cubics = c
                                            best_seg = seg_c
                            # Stage 2: focused fine polish around u_best_2c
                            u_fine = sorted({round(max(u_lo_sp, min(u_hi_sp, u_best_2c + du)), 3) for du in (-0.04, 0.0, 0.04)})
                            a_pairs = [
                                (0.90, 0.90),
                                (0.74, 0.94),
                                (0.94, 0.74),
                            ]
                            # Cache tributary coupling penalty once per u_p in Stage 2
                            for u_p in u_fine:
                                tr_pen_u = 0.0
                                if has_tribs:
                                    c_ref = make_spine_param(outer["x"], outer["yTop"], x_target, y_merge, gap_top,
                                                             u_p, 0.88, 0.88, 1.55, 1.55, 0.24, one_cubic=False)
                                    tr_pen_u = trib_coupling_pen(c_ref)
                                for a1, a2 in a_pairs:
                                    for tf in (1.30, 1.75):
                                        for sf in (0.18, 0.34):
                                            c = make_spine_param(outer["x"], outer["yTop"], x_target, y_merge, gap_top,
                                                                 u_p, a1, a2, tf, tf, sf, one_cubic=False)
                                            sc, seg_c = eval_cand(c, 1.0, hw0_sp, hw1_sp, 5)
                                            if sc is not None:
                                                sc += tr_pen_u
                                                if sc < best_sc:
                                                    best_sc = sc
                                                    best_sp = (u_p, a1, a2, tf, tf, sf, False)
                                                    best_cubics = c
                                                    best_seg = seg_c
                        else:
                            u_cands = [max(u_lo_sp, min(u_hi_sp, u_base))] if nl_loc > 1 else [0.44, 0.50, 0.56]
                            for u_p in u_cands:
                                tr_pen_u = 0.0
                                if has_tribs:
                                    c_ref = make_spine_param(outer["x"], outer["yTop"], x_target, y_merge, gap_top,
                                                             u_p, 0.88, 0.88, 1.55, 1.55, 0.24, one_cubic=False)
                                    tr_pen_u = trib_coupling_pen(c_ref)
                                for a1, a2 in ((0.88, 0.88), (0.74, 0.94), (0.94, 0.74)):
                                    for tf in (1.30, 1.75):
                                        for sf in (0.18, 0.34):
                                            c = make_spine_param(outer["x"], outer["yTop"], x_target, y_merge, gap_top,
                                                                 u_p, a1, a2, tf, tf, sf, one_cubic=False)
                                            sc, seg_c = eval_cand(c, 1.0, hw0_sp, hw1_sp, 5)
                                            if sc is not None:
                                                sc += tr_pen_u
                                                if sc < best_sc:
                                                    best_sc = sc
                                                    best_sp = (u_p, a1, a2, tf, tf, sf, False)
                                                    best_cubics = c
                                                    best_seg = seg_c

                    if best_sp is not None:
                        spine_params[(pk, t, d)] = best_sp
                        if sep_w > 0.0 and best_seg is not None:
                            geom_t[(pk, "sp", d)] = best_seg
                    else:
                        best_cubics = make_spine_baseline(outer["x"], outer["yTop"], x_target, y_merge, u_base, gap_top, multi_side)

                    # Optimize each tributary's (sJoin, d1_f, d2_f) in 2 fast stages (sweep sJoin -> polish handles)
                    for idx_u in range(1, len(side)):
                        u_st = side[idx_u]
                        w_u = sw_of(u_st["w"], is_f)
                        hw_u = 0.5 * w_u
                        rem = (x_target - u_st["x"]) * d
                        if rem <= 24.0:
                            trib_params[(pk, t, d, idx_u)] = (1.0, 0.78, 0.54)
                            continue
                        s_min = find_spine_join(best_cubics, u_st["x"] + d * min(rem * 0.5, 18.0),
                                                max(gap_top + 6.0, u_st["yTop"] + 14.0), d)
                        s_max = min(0.97, max(s_min + 0.02, find_spine_join(best_cubics, x_target - d * 4.0, gap_top + 6.0, d)))
                        s_grid = [s_min + (s_max - s_min) * (k_g / 6.0) for k_g in range(7)] + [1.0]
                        tr_xlo = min(u_st["x"], x_target) - sep_t - 10.0
                        tr_xhi = max(u_st["x"], x_target) + sep_t + 10.0
                        tr_others = [o for o in others if o[2] >= tr_xlo and o[0] <= tr_xhi] if others else []
                        best_tr = None
                        best_tsc = 1e18
                        best_tseg = None
                        sj_scores = []
                        # Stage 1: sweep all sJoin candidates with 2 canonical handle presets
                        for sj in s_grid:
                            if sj >= 0.98:
                                adx_u = abs(x_target - u_st["x"])
                                tc = make_spine_param(u_st["x"], u_st["yTop"], x_target, y_merge, gap_top,
                                                      min(0.66, max(0.36, u_base + 0.06)),
                                                      0.64 if adx_u < 65.0 else 0.86,
                                                      0.60 if adx_u < 65.0 else 0.84,
                                                      1.50, 1.50, 0.30,
                                                      one_cubic=(adx_u < 65.0))
                                sc, seg_t = eval_cand(tc, 0.8, hw_u, hw_u, 4, tr_others)
                                if sc is not None and sc < best_tsc:
                                    best_tsc = sc
                                    best_tr = (1.0, 0.78, 0.54)
                                    best_tseg = seg_t
                                continue
                            jx, jy, jdx, jdy, *_ = eval_spline(best_cubics, sj)
                            if (jx - u_st["x"]) * d < 12.0 or jy - u_st["yTop"] < 12.0:
                                continue
                            jln = math.hypot(jdx, jdy) or 1.0
                            ux, uy = jdx / jln, jdy / jln
                            sj_best = 1e18
                            for d1_f, d2_f in ((0.76, 0.52), (0.90, 0.64)):
                                tc = [make_trib_cubic(u_st["x"], u_st["yTop"], jx, jy, ux, uy, gap_top, d1_f, d2_f)]
                                sc, seg_t = eval_cand(tc, 0.6, hw_u, hw_u, 4, tr_others)
                                if sc is not None:
                                    if sc < sj_best:
                                        sj_best = sc
                                    if sc < best_tsc:
                                        best_tsc = sc
                                        best_tr = (round(sj, 4), d1_f, d2_f)
                                        best_tseg = seg_t
                            if sj_best < 1e17:
                                sj_scores.append((sj_best, sj, jx, jy, ux, uy))
                        # Stage 2: polish (d1_f, d2_f) on top 2 sJoin locations
                        sj_scores.sort(key=lambda item: item[0])
                        for _, sj, jx, jy, ux, uy in sj_scores[:2]:
                            for d1_f in (0.60, 0.78, 0.92):
                                for d2_f in (0.42, 0.56, 0.70):
                                    tc = [make_trib_cubic(u_st["x"], u_st["yTop"], jx, jy, ux, uy, gap_top, d1_f, d2_f)]
                                    sc, seg_t = eval_cand(tc, 0.6, hw_u, hw_u, 4, tr_others)
                                    if sc is not None and sc < best_tsc:
                                        best_tsc = sc
                                        best_tr = (round(sj, 4), d1_f, d2_f)
                                        best_tseg = seg_t
                        if best_tr is not None:
                            trib_params[(pk, t, d, idx_u)] = best_tr
                            if sep_w > 0.0 and best_tseg is not None:
                                geom_t[(pk, "tr", d, idx_u)] = best_tseg


def _opt_worker(args: tuple[str, dict, str, float, float]) -> tuple[str, str, dict]:
    k, sub, lbl, sep_weight, sep_target = args
    opt = HierarchyOptimizer(sub, label=lbl, sep_weight=sep_weight, sep_target=sep_target)
    return k, lbl, opt.optimize()


# ----------------------------------------------------------------------------- CI Entrypoint
def precompute_hierarchy(catalog: dict, verbose: bool = True, jobs: int | None = None,
                         sep_weight: float | None = None, sep_target: float | None = None,
                         only_default: bool = False) -> dict:
    """Pre-calculate & iteratively optimize all distinct active filter subgraphs in `catalog`."""
    t_start = time.perf_counter()
    sw_val, st_val = resolve_sep_params(sep_weight, sep_target)
    techs = [""] + list((catalog.get("technologies") or {}).keys())
    combos = [("", "full", True, "")]  # default view first so its label is clean
    if not only_default:
        for tech in techs:
            for stage in STAGES:
                for fb in (True, False):
                    for ver in ("", "clean", "robust"):
                        c = (tech, stage, fb, ver)
                        if c != ("", "full", True, ""):
                            combos.append(c)

    # Deduplicate canonical subgraphs across all (tech, stage, fb, ver) combinations
    unique: dict[str, tuple[dict, list[tuple]]] = {}
    for tech, stage, fb, ver in combos:
        sub = extract_subgraph(catalog, tech=tech, stage=stage, fb=fb, ver=ver)
        if sub is None:
            continue
        k = sub["key"]
        if k not in unique:
            unique[k] = (sub, [(tech, stage, fb, ver)])
        else:
            # Keep max box subtitle text widths across all filter combos mapping to this subgraph
            prev_sub, clist = unique[k]
            clist.append((tech, stage, fb, ver))
            for nk, nd in sub["nodes"].items():
                w_new = max((text_width(a, WIDE_MODE["subFs"], 500, 0.01) + text_width(b, WIDE_MODE["subFs"], 500, 0.01) for a, b in nd["subPairs"]), default=0.0)
                w_old = max((text_width(a, WIDE_MODE["subFs"], 500, 0.01) + text_width(b, WIDE_MODE["subFs"], 500, 0.01) for a, b in prev_sub["nodes"][nk]["subPairs"]), default=0.0)
                if w_new > w_old:
                    prev_sub["nodes"][nk]["subPairs"] = nd["subPairs"]

    def combo_label(c) -> str:
        tech, stage, fb, ver = c
        if c == ("", "full", True, ""):
            return "default (all)"
        parts = []
        if tech:
            parts.append(f"tech={tech}")
        if stage != "full" or not fb:
            parts.append(f"stage={stage}&fb={1 if fb else 0}")
        if ver:
            parts.append(f"ver={ver}")
        return "&".join(parts) or "default"

    tasks = [(k, sub, combo_label(clist[0]), sw_val, st_val) for k, (sub, clist) in unique.items()]
    # Longest-processing-time-first scheduling avoids worker stragglers across 4-core CI runners
    tasks_sched = sorted(tasks, key=lambda item: -(len(item[1]["ce"]) + len(item[1]["nodes"])))
    n_workers = min(len(tasks), max(1, jobs if jobs is not None else (os.cpu_count() or 2)))
    if verbose:
        print(f"hierarchy-opt: optimizing {len(tasks)} distinct filter subgraphs ({n_workers} workers, sep_weight={sw_val:g}, sep_target={st_val:g}px)...")

    results: list[tuple[str, str, dict]]
    if n_workers > 1 and len(tasks) > 1:
        with cf.ProcessPoolExecutor(max_workers=n_workers) as pool:
            res_map = {k: (k, lbl, res) for k, lbl, res in pool.map(_opt_worker, tasks_sched)}
        results = [res_map[t[0]] for t in tasks]
    else:
        results = [_opt_worker(t) for t in tasks]

    views: dict[str, dict] = {}
    for k, lbl, res in results:
        sub = unique[k][0]
        views[k] = res
        m = res["metrics"]
        if verbose:
            print(
                f"  [{lbl}] {len(sub['nodes'])} nodes, {len(sub['ce'])}+{len(sub['fe'])} edges "
                f"({m['iters']} iters, {m['elapsed_ms']:.0f} ms): "
                f"L {m['initial_length']:.0f}->{m['final_length']:.0f} ({m['length_delta_pct']:+.1f}%), "
                f"sharp {m['initial_sharpness']:.3f}->{m['final_sharpness']:.3f} ({m['sharpness_delta_pct']:+.1f}%), "
                f"maxK {m['initial_max_curvature']:.4f}->{m['final_max_curvature']:.4f}, "
                f"cross {m['initial_crossings']}->{m['final_crossings']}, "
                f"clear min={m['final_min_clear']:.1f} p10={m['final_p10_clear']:.1f} mean={m['final_mean_clear']:.1f} "
                f"crowd={m['final_crowded_pct']:.1f}%, col={m['collisions']}"
            )
            if lbl == "default (all)" or m["initial_order"] != m["final_order"]:
                if lbl == "default (all)":
                    for h in m["history"]:
                        print(
                            f"    iter {h['iter']} ({h['stage']:24s}): "
                            f"L={h['length']:7.1f}  sharp={h['sharpness']:.3f}  "
                            f"bend={h['bending_energy']:.3f}  maxK={h['max_curvature']:.4f}  "
                            f"cross={h['crossings']}  sepPen={h.get('sep_pen', 0.0):6.1f}"
                        )
                if m["initial_order"] != m["final_order"]:
                    print(f"    order init : {m['initial_order']}")
                    print(f"    order final: {m['final_order']}")

    total_s = time.perf_counter() - t_start
    if verbose:
        print(f"hierarchy-opt: {len(views)} precomputed layouts ready in {total_s:.2f}s")

    return {
        "schema": "aicdb-hierarchy/1",
        "generated": catalog.get("generated"),
        "target_avail": TARGET_AVAIL,
        "sep_weight": sw_val,
        "sep_target": st_val,
        "elapsed_s": round(total_s, 3),
        "views": views,
    }


def main():
    import argparse

    ap = argparse.ArgumentParser(description="Pre-calculate optimized hierarchy spline layouts from catalog.json")
    ap.add_argument("catalog", type=Path)
    ap.add_argument("-o", "--out", type=Path)
    ap.add_argument("--sep-weight", type=float, default=None,
                    help="Weight on parallelism-weighted edge-to-edge trace separation penalty (or HIER_SEP_WEIGHT)")
    ap.add_argument("--sep-target", type=float, default=None,
                    help="Target edge-to-edge clearance in px between parallel traces (or HIER_SEP_TARGET)")
    ap.add_argument("--jobs", type=int, default=None, help="Worker processes (default: CPU count)")
    ap.add_argument("--only-default", action="store_true", help="Optimize only the default (all) view")
    args = ap.parse_args()
    cat = json.loads(args.catalog.read_text())
    data = precompute_hierarchy(
        cat,
        verbose=True,
        jobs=args.jobs,
        sep_weight=args.sep_weight,
        sep_target=args.sep_target,
        only_default=args.only_default,
    )
    if args.out:
        args.out.write_text(json.dumps(data, separators=(",", ":"), ensure_ascii=False))
        print(f"wrote {args.out} ({args.out.stat().st_size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
