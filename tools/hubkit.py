#!/usr/bin/env python3
"""hubkit — build, validate and preview the AICDB analog hub (schema aicdb-hub/2).

  validate DOCS_DIR [--id ID]    check a component export (DOCS_DIR/hub/component.json, or the
                                 output of the repo's hub/export.py) incl. pages, detail docs, blocks
  preview  DOCS_DIR [--id ID]    build a one-component hub and serve it on http://127.0.0.1:8000
  build    --root DIR            assemble the full site from every source in sources.json

What gets published: ONLY files referenced as hosted (`src` of blocks, pages, design detail docs,
`files.schematic`, `files.thumbnail`), plus WebP thumbnails rendered from every referenced GDS.
GDS files, netlists and other `file` references are NOT published; the site links to the raw
file in the (private) source repository at the exported commit.

Paths: "hub/..." resolves inside the export directory (docs/hub/ for a committed export, the
exporter's output dir otherwise); any other relative path resolves inside docs/.
Python >= 3.9 stdlib; thumbnails additionally need `pip install gdstk pillow`.
"""
from __future__ import annotations

import argparse
import base64
import concurrent.futures as cf
import fnmatch
import functools
import gzip
import hashlib
import http.server
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

SCHEMA = "aicdb-hub/2"
STAGES = ("pre", "partial", "full")
HUB_ROOT = Path(__file__).resolve().parent.parent
ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
HOSTED_FILE_KEYS = ("schematic", "thumbnail")
REPO_FILE_KEYS = ("gds", "netlist", "pex_netlist", "lvs_netlist", "data")
BLOCK_TYPES = {"section", "markdown", "note", "code", "stats", "kv", "image", "layout", "gallery",
               "downloads", "tabs", "table", "chart", "explorer"}
DEFAULT_THUMB_CACHE = Path(os.environ.get("HUB_THUMB_CACHE", Path.home() / ".cache" / "aicdb-hub" / "thumbs"))


# ----------------------------------------------------------------------------- reporting
class Report:
    def __init__(self, label: str):
        self.label, self.errors, self.warnings = label, [], []

    def err(self, msg: str):
        self.errors.append(msg)

    def warn(self, msg: str):
        self.warnings.append(msg)

    def print(self, limit: int = 25):
        for kind, items in (("ERROR", self.errors), ("warn", self.warnings)):
            for m in items[:limit]:
                print(f"  [{kind}] {self.label}: {m}")
            if len(items) > limit:
                print(f"  [{kind}] {self.label}: ... and {len(items) - limit} more")


def _is_num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool)


def _excluded(rel: str, exclude) -> bool:
    for pat in exclude:
        if fnmatch.fnmatch(rel, pat) or (pat.startswith("**/") and fnmatch.fnmatch(rel, pat[3:])):
            return True
    return False


# ----------------------------------------------------------------------------- export access
class Export:
    """A loaded component export: component dict + where its files live."""

    def __init__(self, cid: str, docs: Path, hubdir: Path, comp: dict, origin: str, tmp=None):
        self.cid, self.docs, self.hubdir, self.comp, self.origin, self._tmp = cid, docs, hubdir, comp, origin, tmp

    def path(self, rel: str) -> Path:
        if rel.startswith("hub/"):
            return self.hubdir / rel[4:]
        return self.docs / rel

    def close(self):
        if self._tmp:
            self._tmp.cleanup()


def _run_export(script: Path, args: list[str], cid: str, rep: Report, label: str, origin: str, docs: Path) -> Export | None:
    script = script.resolve()        # it runs with cwd = its own directory, so never pass a relative path
    tmp = tempfile.TemporaryDirectory(prefix=f"hub-{cid}-")
    out = Path(tmp.name)
    # -I: isolated mode (no PYTHON* env, no user site-packages, script dir not implied) — exporters are stdlib only
    r = subprocess.run([sys.executable, "-I", str(script), *args(docs.resolve(), out.resolve())], capture_output=True, text=True,
                       cwd=str(script.parent))
    if r.returncode != 0 or not (out / "component.json").is_file():
        rep.err(f"{label} failed (exit {r.returncode}):\n{(r.stderr or r.stdout)[-3000:]}")
        tmp.cleanup()
        return None
    try:
        comp = json.loads((out / "component.json").read_text())
    except json.JSONDecodeError as e:
        rep.err(f"{label} output is not valid JSON: {e}")
        tmp.cleanup()
        return None
    return Export(cid or comp.get("id"), docs, out, comp, origin, tmp)


def load_export(cid: str | None, docs: Path, rep: Report, exporter: str = "hub/export.py") -> Export | None:
    """Order: the repo's own exporter (<repo>/hub/export.py, run isolated with --docs/--out into a
    fresh temp dir) -> fallback to docs/hub/component.json."""
    native = docs / "hub" / "component.json"
    repo_exporter = docs.parent / exporter
    if repo_exporter.is_file():
        return _run_export(repo_exporter, lambda d, o: ["--docs", str(d), "--out", str(o)], cid, rep,
                           f"repo exporter {exporter}", "repo", docs)
    if native.is_file():
        try:
            comp = json.loads(native.read_text())
        except json.JSONDecodeError as e:
            rep.err(f"{native}: invalid JSON: {e}")
            return None
        return Export(cid or comp.get("id"), docs, docs / "hub", comp, "native")
    rep.err(f"no docs/hub/component.json and no {exporter} next to {docs} (see REPO_STANDARD.md)")
    return None


# ----------------------------------------------------------------------------- reference collection
class Refs:
    def __init__(self):
        self.hosted: dict[str, str] = {}     # rel path -> where it was referenced
        self.containers: list[tuple[str, str]] = []  # (rel path, where) — JSON docs holding blocks
        self.gds: dict[tuple[str, str], str] = {}    # (gds rel, cell) -> where
        self.repo: dict[str, str] = {}       # rel path -> where


def walk_blocks(blocks, where: str, refs: Refs, rep: Report, depth=0):
    if blocks is None:
        return
    if not isinstance(blocks, list):
        rep.err(f"{where}: blocks must be a list")
        return
    for i, b in enumerate(blocks):
        w = f"{where}[{i}]"
        if not isinstance(b, dict):
            rep.err(f"{w}: block must be an object")
            continue
        t = b.get("type")
        if t not in BLOCK_TYPES:
            rep.err(f"{w}: unknown block type {t!r} (known: {', '.join(sorted(BLOCK_TYPES))})")
            continue
        w = f"{w}<{t}{(':' + str(b.get('title'))[:40]) if b.get('title') else ''}>"
        if b.get("stage") is not None and b["stage"] not in STAGES:
            rep.err(f"{w}: stage must be one of {STAGES}")
        if "src" in b and t in ("image", "chart", "table", "explorer"):
            if not isinstance(b["src"], str):
                rep.err(f"{w}: src must be a string path")
            else:
                refs.hosted.setdefault(b["src"], w)
        if t == "image" and not (b.get("src") or b.get("gds")):
            rep.err(f"{w}: image needs src (hosted image) or gds")
        if t in ("image", "layout") and b.get("gds"):
            refs.gds.setdefault((b["gds"], b.get("cell") or ""), w)
            refs.repo.setdefault(b["gds"], w)
        if t == "layout" and not b.get("gds"):
            rep.err(f"{w}: layout needs gds")
        if t == "chart" and not (b.get("src") or isinstance(b.get("data"), list)):
            rep.err(f"{w}: chart needs data[] (Plotly traces) or src")
        if t == "table" and not (b.get("src") or isinstance(b.get("rows"), list)):
            rep.err(f"{w}: table needs rows[] or src")
        if t == "explorer" and not b.get("src"):
            rep.err(f"{w}: explorer needs src (columnar JSON)")
        if t == "gallery":
            for j, it in enumerate(b.get("items") or []):
                if it.get("src"):
                    refs.hosted.setdefault(it["src"], f"{w}.items[{j}]")
                elif it.get("gds"):
                    refs.gds.setdefault((it["gds"], it.get("cell") or ""), f"{w}.items[{j}]")
                    refs.repo.setdefault(it["gds"], f"{w}.items[{j}]")
                else:
                    rep.err(f"{w}.items[{j}]: needs src or gds")
        if t == "downloads":
            for j, it in enumerate(b.get("items") or []):
                if it.get("file"):
                    refs.repo.setdefault(it["file"], f"{w}.items[{j}]")
                elif it.get("src"):
                    refs.hosted.setdefault(it["src"], f"{w}.items[{j}]")
                elif not it.get("url"):
                    rep.err(f"{w}.items[{j}]: needs file (repo), src (hosted) or url")
        if t == "section":
            walk_blocks(b.get("blocks"), w, refs, rep, depth + 1)
        if t == "tabs":
            for j, tab in enumerate(b.get("tabs") or []):
                walk_blocks(tab.get("blocks"), f"{w}.tabs[{j}]", refs, rep, depth + 1)


def check_data_file(ex: Export, rel: str, where: str, rep: Report):
    """Light structural check of chart/table/explorer JSON referenced by src."""
    if not rel.endswith(".json"):
        return
    p = ex.path(rel)
    try:
        d = json.loads(p.read_text())
    except Exception as e:  # noqa: BLE001
        rep.err(f"{where}: {rel} is not valid JSON ({e})")
        return
    if "<chart" in where and not isinstance(d.get("data"), list):
        rep.err(f"{where}: {rel} must be a Plotly figure {{data: [...], layout: {{...}}}}")
    if "<table" in where and not isinstance(d.get("rows"), list):
        rep.err(f"{where}: {rel} must contain rows[] (and optionally columns[])")
    if "<explorer" in where:
        cols = d.get("columns")
        if not (isinstance(cols, dict) or isinstance(d.get("rows"), list)):
            rep.err(f"{where}: {rel} must contain columns{{key: [...]}} (columnar) or rows[]")
        elif isinstance(cols, dict):
            lens = {len(v) for v in cols.values() if isinstance(v, list)}
            if len(lens) > 1:
                rep.err(f"{where}: {rel} columns have different lengths {sorted(lens)}")


# ----------------------------------------------------------------------------- validation
def validate(ex: Export, rep: Report, exclude=()) -> Refs:
    comp = ex.comp
    refs = Refs()
    if comp.get("schema") != SCHEMA:
        rep.err(f'"schema" must be "{SCHEMA}" (got {comp.get("schema")!r})')
    for k in ("id", "name", "title", "technology", "metrics", "designs"):
        if k not in comp:
            rep.err(f'missing top-level key "{k}"')
    if rep.errors:
        return refs
    if not ID_RE.match(str(comp["id"])):
        rep.err(f'bad component id {comp["id"]!r}')
    mkeys = set()
    for m in comp["metrics"] if isinstance(comp["metrics"], list) else []:
        if not isinstance(m, dict) or "key" not in m or "label" not in m:
            rep.err(f"metric needs key+label: {m!r}")
            continue
        if m["key"] in mkeys:
            rep.err(f'duplicate metric key {m["key"]!r}')
        mkeys.add(m["key"])
        if m.get("better") not in (None, "high", "low"):
            rep.err(f'metric {m["key"]}: better must be "high", "low" or absent')
    if not mkeys:
        rep.err('"metrics" must be a non-empty list')

    axes = comp.get("axes", {})
    axis_vals = {}
    for ak, a in axes.items():
        if not isinstance(a, dict) or "label" not in a or not isinstance(a.get("values"), list):
            rep.err(f"axis {ak!r} needs label + values[]")
            continue
        ids = [v.get("id") for v in a["values"] if isinstance(v, dict)]
        if len(ids) != len(set(ids)) or None in ids:
            rep.err(f"axis {ak!r}: value ids must be unique and present")
        axis_vals[ak] = set(ids)

    def check_view(view: dict, where: str):
        mx = view.get("matrix")
        if mx:
            for ak in mx.get("rows", []) + mx.get("cols", []):
                if ak not in axes:
                    rep.err(f"{where}.matrix references unknown axis {ak!r}")
            for k in mx.get("metrics", []):
                if k not in mkeys:
                    rep.err(f"{where}.matrix references unknown metric {k!r}")
            if not mx.get("rows"):
                rep.err(f"{where}.matrix.rows must name at least one axis")
        for k in view.get("card_metrics", []):
            if k not in mkeys:
                rep.err(f"{where}.card_metrics references unknown metric {k!r}")

    check_view(comp, "component")
    fam_ids = set()
    for f in comp.get("families", []) or []:
        if "id" not in f or "label" not in f:
            rep.err(f"family needs id+label: {f!r}")
            continue
        fam_ids.add(f["id"])
        check_view(f, f'families[{f["id"]}]')

    for j, b in enumerate(comp.get("builds_on") or []):
        if not (isinstance(b, dict) and b.get("id")):
            rep.err(f"builds_on[{j}]: needs id (+ optional role)")
    page_ids = set()
    for i, pg in enumerate(comp.get("pages", []) or []):
        w = f"pages[{i}]"
        if not isinstance(pg, dict) or not pg.get("id") or not pg.get("title"):
            rep.err(f"{w}: page needs id + title")
            continue
        if pg["id"] in page_ids:
            rep.err(f"{w}: duplicate page id {pg['id']!r}")
        page_ids.add(pg["id"])
        if pg.get("src"):
            refs.hosted.setdefault(pg["src"], w)
            refs.containers.append((pg["src"], f"page {pg['id']}"))
        elif isinstance(pg.get("blocks"), list):
            walk_blocks(pg["blocks"], f"page {pg['id']}", refs, rep)
        else:
            rep.err(f"{w}: page needs src (JSON with blocks) or inline blocks")

    designs = comp["designs"]
    if not isinstance(designs, list) or not designs:
        rep.err('"designs" must be a non-empty list')
        return refs
    seen = set()
    for d in designs:
        did = d.get("id")
        tag = f"design {did!r}"
        if not did or not ID_RE.match(str(did)):
            rep.err(f"{tag}: id missing or not [A-Za-z0-9._-]")
            continue
        if did in seen:
            rep.err(f"{tag}: duplicate id")
        seen.add(did)
        if not d.get("title"):
            rep.err(f"{tag}: missing title")
        if fam_ids and d.get("family") not in fam_ids:
            rep.err(f"{tag}: family {d.get('family')!r} not declared in families[]")
        if "vdd" not in d or not (d["vdd"] is None or _is_num(d["vdd"])):
            rep.err(f"{tag}: vdd must be a number (volts) or null")
        for ak, av in (d.get("axes") or {}).items():
            if ak not in axis_vals:
                rep.err(f"{tag}: unknown axis {ak!r}")
            elif av not in axis_vals[ak]:
                rep.err(f"{tag}: axis {ak}={av!r} not in axes.{ak}.values")
        res = d.get("results") or {}
        if not res and not d.get("na"):
            rep.err(f"{tag}: results{{}} is empty — need at least one of {STAGES} (or set \"na\": \"reason\" for a not-applicable placeholder)")
        for st, r in res.items():
            if st not in STAGES:
                rep.err(f"{tag}: unknown stage {st!r} (use {STAGES})")
                continue
            for mk, mv in (r.get("metrics") or {}).items():
                if mk not in mkeys:
                    if mv is not None:
                        rep.warn(f"{tag}: results.{st} has undeclared metric {mk!r} (ignored by UI)")
                elif mv is not None and not _is_num(mv):
                    rep.err(f"{tag}: results.{st}.metrics.{mk} must be number or null")
            for cnt in ("pvt", "mc"):
                c = r.get(cnt)
                if c is not None and not (isinstance(c, dict) and _is_num(c.get("pass")) and _is_num(c.get("total"))):
                    rep.err(f"{tag}: results.{st}.{cnt} must be {{pass, total}}")
        phys = d.get("physical") or {}
        for k in ("drc", "lvs", "pex"):
            ok = (True, False, None, "partial") if k == "pex" else (True, False, None)
            if k in phys and phys[k] not in ok:
                rep.err(f"{tag}: physical.{k} must be true/false/null" + (' or "partial"' if k == 'pex' else ''))
        files = d.get("files") or {}
        if "layout" in files:
            rep.err(f"{tag}: files.layout is not supported in aicdb-hub/2 — give files.gds (thumbnail is rendered)")
        for k in HOSTED_FILE_KEYS:
            if files.get(k):
                refs.hosted.setdefault(files[k], f"{tag}.files.{k}")
        for k in REPO_FILE_KEYS:
            if files.get(k):
                refs.repo.setdefault(files[k], f"{tag}.files.{k}")
        if files.get("gds"):
            refs.gds.setdefault((files["gds"], ""), f"{tag}.files.gds")
        for j, im in enumerate(d.get("images") or []):
            if im.get("src"):
                refs.hosted.setdefault(im["src"], f"{tag}.images[{j}]")
            elif im.get("gds"):
                refs.gds.setdefault((im["gds"], im.get("cell") or ""), f"{tag}.images[{j}]")
                refs.repo.setdefault(im["gds"], f"{tag}.images[{j}]")
            else:
                rep.err(f"{tag}.images[{j}]: needs src or gds")
        for j, it in enumerate(d.get("downloads") or []):
            if it.get("file"):
                refs.repo.setdefault(it["file"], f"{tag}.downloads[{j}]")
            elif it.get("src"):
                refs.hosted.setdefault(it["src"], f"{tag}.downloads[{j}]")
            elif not it.get("url"):
                rep.err(f"{tag}.downloads[{j}]: needs file, src or url")
        if d.get("detail"):
            refs.hosted.setdefault(d["detail"], f"{tag}.detail")
            refs.containers.append((d["detail"], f"{tag}.detail"))
        for j, u in enumerate(d.get("uses") or []):
            if not (isinstance(u, dict) and u.get("component") and u.get("design")):
                rep.err(f"{tag}.uses[{j}]: needs component + design (+ optional role)")

    # container docs (pages, design details): parse and walk their blocks
    for rel, where in refs.containers:
        p = ex.path(rel)
        if not p.is_file():
            continue  # reported below as a missing hosted file
        try:
            doc = json.loads(p.read_text())
        except json.JSONDecodeError as e:
            rep.err(f"{where}: {rel} invalid JSON: {e}")
            continue
        if not isinstance(doc.get("blocks"), list):
            rep.err(f"{where}: {rel} must be an object with blocks[]")
            continue
        walk_blocks(doc["blocks"], f"{where}:{rel}", refs, rep)

    # existence checks
    missing = 0
    for rel, where in refs.hosted.items():
        if rel.startswith(("/", "http:", "https:")) or ".." in rel.split("/"):
            rep.err(f"{where}: hosted path must be relative inside the export/docs: {rel!r}")
            continue
        if not ex.path(rel).is_file():
            missing += 1
            if missing <= 15:
                rep.err(f"{where}: hosted file not found: {rel}")
        elif _excluded(rel, exclude):
            rep.err(f"{where}: {rel} matches the hub's exclude patterns and cannot be hosted")
    if missing > 15:
        rep.err(f"... {missing} hosted files missing in total")
    for rel, where in list(refs.hosted.items()):
        if "<" in where and ex.path(rel).is_file():
            check_data_file(ex, rel, where, rep)
    rmissing = 0
    for rel, where in refs.repo.items():
        if rel.startswith("hub/"):
            rep.err(f"{where}: repo file references must be docs-relative, not hub/: {rel}")
        elif not (ex.docs / rel).is_file():
            rmissing += 1
            if rmissing <= 10:
                rep.warn(f"{where}: repo file not found in docs/ (link would be dead): {rel}")
    for (g, _cell), where in refs.gds.items():
        if not g.endswith((".gds", ".gds.gz", ".gdsii")):
            rep.err(f"{where}: gds must point to a .gds or .gds.gz file: {g}")
    return refs


# ----------------------------------------------------------------------------- thumbnails & gallery
GALLERY_VERSION = "2"
GALLERY_PACK_MAX_BYTES = 1_500_000


def _thumb_job(args):
    gds, cell, tech, cache_dir = args
    sys.path.insert(0, str(HUB_ROOT / "tools"))
    import gdsthumb  # noqa: E402
    key = gdsthumb.cache_key(Path(gds), cell or None, 960, tech)
    img, meta = Path(cache_dir) / f"{key}.webp", Path(cache_dir) / f"{key}.json"
    if img.is_file() and meta.is_file():
        return key, json.loads(meta.read_text()), None
    try:
        info = gdsthumb.render(Path(gds), img, cell or None, 960, tech)
        tmp = meta.with_name(f".{meta.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(info))
        os.replace(tmp, meta)
        return key, info, None
    except Exception as e:  # noqa: BLE001
        return key, None, f"{type(e).__name__}: {e}"


def render_thumbs(ex: Export, refs: Refs, cache_dir: Path, rep: Report, jobs: int) -> tuple[dict, dict[str, bytes], dict[str, bytes]]:
    if not refs.gds:
        return {}, {}, {}
    try:
        import gdstk  # noqa: F401
        import PIL  # noqa: F401
    except ImportError:
        rep.warn("gdstk/Pillow not installed — layout thumbnails skipped (pip install gdstk pillow)")
        return {}, {}, {}
    cache_dir.mkdir(parents=True, exist_ok=True)
    default_tech = ex.comp.get("technology", "gf180mcuD")
    gds_tech = {d.get("files", {}).get("gds"): d.get("technology") or default_tech
                for d in ex.comp.get("designs", []) if d.get("files", {}).get("gds")}
    tasks, keys = [], []
    for (g, cell), where in refs.gds.items():
        p = ex.docs / g
        if not p.is_file():
            rep.warn(f"{where}: GDS not found for thumbnail: {g}")
            continue
        tasks.append((str(p), cell, gds_tech.get(g, default_tech), str(cache_dir)))
        keys.append((g, cell))
    thumbs = {}
    blobs: dict[str, bytes] = {}
    raw_thumbs: dict[str, bytes] = {}
    with cf.ProcessPoolExecutor(max_workers=max(1, jobs)) as pool:
        for (g, cell), (key, info, err) in zip(keys, pool.map(_thumb_job, tasks, chunksize=4)):
            if err:
                rep.warn(f"thumbnail failed for {g}{' cell ' + cell if cell else ''}: {err}")
                continue
            raw_webp = (cache_dir / f"{key}.webp").read_bytes()
            wkey = key[:16]
            rel_t = f"thumbs/{wkey}.webp"
            if rel_t not in blobs:
                blobs[rel_t] = json.dumps(base64.b64encode(raw_webp).decode("ascii")).encode("ascii")
                raw_thumbs[rel_t] = raw_webp
            thumbs[f"{g}|{cell}"] = {"src": rel_t, "cell": info.get("cell"),
                                     "width_um": info.get("width_um"), "height_um": info.get("height_um")}
    return thumbs, blobs, raw_thumbs


def _gallery_jpeg_job(args):
    src_key, raw_bytes = args
    sys.path.insert(0, str(HUB_ROOT / "tools"))
    import gdsthumb  # noqa: E402
    try:
        jpg, w, h = gdsthumb.make_gallery_jpeg(raw_bytes)
        return src_key, jpg, w, h, None
    except Exception as e:  # noqa: BLE001
        return src_key, None, 0, 0, f"{type(e).__name__}: {e}"


def _design_gallery_src(comp: dict, d: dict) -> str | None:
    files = d.get("files") or {}
    gds = files.get("gds")
    if gds:
        t = (comp.get("thumbs") or {}).get(f"{gds}|")
        if t and t.get("src"):
            return t["src"]
    th = files.get("thumbnail")
    if th and not str(th).lower().endswith(".svg"):
        return th
    return None


def extract_raw_images_from_dst(comp: dict, dst: Path) -> dict[str, bytes]:
    """Read already-rendered layout WebP/thumbnail bytes from a component's shard dir."""
    needed: set[str] = set()
    for d in comp.get("designs") or []:
        src = _design_gallery_src(comp, d)
        if src:
            needed.add(src)
    if not needed:
        return {}
    raw_images: dict[str, bytes] = {}
    pack_of: dict[str, str] = {}
    for pk in comp.get("packs") or []:
        pid = pk["id"] if isinstance(pk, dict) else pk
        for f in (pk.get("files") if isinstance(pk, dict) else []):
            if f in needed:
                pack_of[f] = pid
    by_pack: dict[str, list[str]] = {}
    for rel in needed:
        if rel in pack_of:
            by_pack.setdefault(pack_of[rel], []).append(rel)
        else:
            fp = dst / rel
            if fp.is_file():
                raw_images[rel] = fp.read_bytes()
    for pid, rels in by_pack.items():
        pf = dst / f"_pack_{pid}.bin"
        if not pf.is_file():
            continue
        pk = json.loads(gzip.decompress(pf.read_bytes()))
        for rel in rels:
            val = pk.get(rel)
            if isinstance(val, str):
                raw_images[rel] = base64.b64decode(val)
    return raw_images


def build_gallery_packs(comp: dict, dst: Path, raw_images: dict[str, bytes], tech_order: list[str],
                        jobs: int, rep: Report | None = None,
                        allowed_techs: set[str] | None = None) -> tuple[dict, int]:
    """Build compact high-compression binary JPEG gallery packs grouped by technology."""
    try:
        import PIL  # noqa: F401
    except ImportError:
        if rep:
            rep.warn("Pillow not installed — chip gallery JPEGs skipped (pip install pillow)")
        return {"v": GALLERY_VERSION, "packs": [], "items": {}}, 0

    t_default = comp.get("technology") or ""
    t_rank = {t: i for i, t in enumerate(tech_order)}
    entries: list[tuple[int, str, int, str, str]] = []
    unique_srcs: dict[str, bytes] = {}
    for idx, d in enumerate(comp.get("designs") or []):
        tech = d.get("technology") or t_default
        if allowed_techs and tech and tech not in allowed_techs:
            continue
        src = _design_gallery_src(comp, d)
        if src and src in raw_images:
            entries.append((t_rank.get(tech, 999), tech, idx, d["id"], src))
            if src not in unique_srcs:
                unique_srcs[src] = raw_images[src]

    # remove stale gallery packs before writing fresh ones
    if dst.is_dir():
        for old in dst.glob("_gpack_*.bin"):
            old.unlink()

    if not unique_srcs:
        return {"v": GALLERY_VERSION, "packs": [], "items": {}}, 0

    tasks = list(unique_srcs.items())
    encoded: dict[str, tuple[bytes, int, int]] = {}
    if len(tasks) >= 32 and jobs > 1:
        with cf.ProcessPoolExecutor(max_workers=max(1, jobs)) as pool:
            for src_key, jpg, w, h, err in pool.map(_gallery_jpeg_job, tasks, chunksize=16):
                if err:
                    if rep:
                        rep.warn(f"gallery JPEG failed for {src_key}: {err}")
                elif jpg:
                    encoded[src_key] = (jpg, w, h)
    else:
        for task in tasks:
            src_key, jpg, w, h, err = _gallery_jpeg_job(task)
            if err:
                if rep:
                    rep.warn(f"gallery JPEG failed for {src_key}: {err}")
            elif jpg:
                encoded[src_key] = (jpg, w, h)

    entries.sort(key=lambda x: (x[0], x[1], x[2]))
    packs: list[str] = []
    items: dict[str, list[int]] = {}
    buf = bytearray()
    in_pack: dict[str, tuple[int, int, int, int]] = {}
    pending_ids: list[tuple[str, int, int, int, int]] = []
    cur_tech: str | None = None
    total_bytes = 0

    def flush():
        nonlocal total_bytes
        if not buf:
            return
        raw = bytes(buf)
        h = hashlib.sha1(raw).hexdigest()[:16]
        fname = f"_gpack_{h}.bin"
        pidx = len(packs)
        dst.mkdir(parents=True, exist_ok=True)
        (dst / fname).write_bytes(raw)
        packs.append(fname)
        for did, off, ln, w, hh in pending_ids:
            items[did] = [pidx, off, ln, w, hh]
        total_bytes += len(raw)
        buf.clear()
        in_pack.clear()
        pending_ids.clear()

    for _, tech, _, did, src in entries:
        enc = encoded.get(src)
        if not enc:
            continue
        jpg, w, hh = enc
        if cur_tech is not None and tech != cur_tech:
            flush()
        cur_tech = tech
        if src in in_pack:
            off, ln, pw, ph = in_pack[src]
            pending_ids.append((did, off, ln, pw, ph))
            continue
        if buf and len(buf) + len(jpg) > GALLERY_PACK_MAX_BYTES:
            flush()
        off = len(buf)
        buf.extend(jpg)
        ln = len(jpg)
        in_pack[src] = (off, ln, w, hh)
        pending_ids.append((did, off, ln, w, hh))
    flush()
    return {"v": GALLERY_VERSION, "packs": packs, "items": items}, total_bytes


# ----------------------------------------------------------------------------- normalization
_DECORATIVE_GLYPH_RE = re.compile(
    r"[\u2022\u2197\u2198\u21BA\u21BB\u21C9\u222E\u223F\u229E\u22A2\u22A3\u22EE\u22EF"
    r"\u2300-\u23FF\u24D8\u2500-\u25FF\u2600-\u27BF\u27F3\u2913\u2B00-\u2BFF"
    r"\uFE0E\uFE0F\U0001F000-\U0001FAFF]"
)
_LEADING_DIV_ICON_RE = re.compile(r"(^|[\n\r]\s*|\*\*|__|\[)\u00F7\s+")


def _strip_decorative_glyphs(s: str) -> str:
    if not isinstance(s, str):
        return s
    if "/\u25A1" not in s and not _LEADING_DIV_ICON_RE.search(s) and not _DECORATIVE_GLYPH_RE.search(s):
        return s
    out = s.replace("/\u25A1", "/sq")
    out = _LEADING_DIV_ICON_RE.sub(r"\1", out)
    out = _DECORATIVE_GLYPH_RE.sub("", out)
    out = re.sub(r"[ \t]{2,}", " ", out)
    out = re.sub(r"(\*\*|__|\[)\s+", r"\1", out)
    return "\n".join(line.strip() for line in out.split("\n"))


def _sanitize_component_glyphs(comp: dict, cat_item: dict | None = None) -> bool:
    changed = False
    if "icon" in comp:
        del comp["icon"]
        changed = True
    if cat_item is not None and "icon" in cat_item:
        del cat_item["icon"]
    for k in ("title", "name", "summary", "group"):
        if isinstance(comp.get(k), str):
            nv = _strip_decorative_glyphs(comp[k])
            if nv != comp[k]:
                comp[k] = nv
                changed = True
        if cat_item is not None and isinstance(cat_item.get(k), str):
            cat_item[k] = _strip_decorative_glyphs(cat_item[k])
    for seq_key, field in (("pages", "title"), ("families", "label")):
        for item in comp.get(seq_key) or []:
            if isinstance(item, dict):
                if "icon" in item:
                    del item["icon"]
                    changed = True
                if isinstance(item.get(field), str):
                    nv = _strip_decorative_glyphs(item[field])
                    if nv != item[field]:
                        item[field] = nv
                        changed = True
        if cat_item is not None:
            for item in cat_item.get(seq_key) or []:
                if isinstance(item, dict):
                    item.pop("icon", None)
                    if isinstance(item.get(field), str):
                        item[field] = _strip_decorative_glyphs(item[field])
    for ax in (comp.get("axes") or {}).values():
        if isinstance(ax, dict):
            for v in ax.get("values") or []:
                if isinstance(v, dict) and isinstance(v.get("label"), str):
                    nv = _strip_decorative_glyphs(v["label"])
                    if nv != v["label"]:
                        v["label"] = nv
                        changed = True
    for d in comp.get("designs") or []:
        if isinstance(d, dict):
            for k in ("title", "summary"):
                if isinstance(d.get(k), str):
                    nv = _strip_decorative_glyphs(d[k])
                    if nv != d[k]:
                        d[k] = nv
                        changed = True
            tags = d.get("tags")
            if isinstance(tags, list):
                ntags = [_strip_decorative_glyphs(t) if isinstance(t, str) else t for t in tags]
                if ntags != tags:
                    d["tags"] = ntags
                    changed = True
    return changed


def _generator_source_meta(src: dict, cid: str, repo: str | None, commit: str | None) -> tuple[str | None, str | None]:
    gs = src.get("generator_source")
    path = gs.get(cid) if isinstance(gs, dict) else (gs if isinstance(gs, str) else None)
    if not path:
        return None, None
    path = path.strip("/")
    repo = repo or src.get("repo")
    ref = commit or src.get("branch") or "main"
    if not repo:
        return path, None
    kind = "blob" if "." in path.rsplit("/", 1)[-1] else "tree"
    return path, f"https://github.com/{repo}/{kind}/{ref}/{path}"


def _apply_generator_source(src: dict, cid: str, comp: dict, cat_item: dict | None = None) -> bool:
    gpath, gurl = _generator_source_meta(src, cid, comp.get("repo"), comp.get("commit"))
    changed = False
    if gpath:
        if comp.get("generator_source") != gpath:
            comp["generator_source"] = gpath
            changed = True
        if gurl and comp.get("generator_url") != gurl:
            comp["generator_url"] = gurl
            changed = True
        if cat_item is not None:
            cat_item["generator_source"] = gpath
            if gurl:
                cat_item["generator_url"] = gurl
    else:
        for k in ("generator_source", "generator_url"):
            if k in comp:
                del comp[k]
                changed = True
            if cat_item is not None and k in cat_item:
                del cat_item[k]
    return changed


def normalize(ex: Export, src: dict, commit: str | None, shard_base: str = "", commit_date: str | None = None) -> dict:
    comp = dict(ex.comp)
    comp.setdefault("repo", src.get("repo"))
    comp["commit"] = commit or comp.get("commit")
    if commit_date or comp.get("commit_date"):
        comp["commit_date"] = commit_date or comp.get("commit_date")
    comp["origin"] = ex.origin
    comp["base"] = f"{shard_base}c/{comp['id']}/"
    if comp.get("repo") and comp["commit"]:
        comp["repo_raw"] = f"https://github.com/{comp['repo']}/raw/{comp['commit']}/{src.get('dir', 'docs')}/"
    _apply_generator_source(src, comp["id"], comp)
    _sanitize_component_glyphs(comp)
    tech_default = comp.get("technology")
    for d in comp["designs"]:
        d.setdefault("technology", tech_default)
        d.setdefault("axes", {})
        d.setdefault("tags", [])
        d.setdefault("physical", {})
        d.setdefault("files", {})
        d.setdefault("results", {})
        for st in list(d.get("results", {})):
            d["results"][st].setdefault("metrics", {})
    if not comp.get("card_metrics"):
        comp["card_metrics"] = [m["key"] for m in comp["metrics"][:4]]
    return comp


def compact_rows(comp: dict) -> list:
    """Per-design summary for the overview: [tech, vdd, family, stageMask, physOk, robustMask, verMask]
    (verMask: stages that carry a robust verdict, for per-field fallback)."""
    rows = []
    for d in comp["designs"]:
        mask = robust = ver = 0
        for i, st in enumerate(STAGES):
            r = d["results"].get(st)
            if r is not None:
                mask |= 1 << i
                if r.get("robust") is not None:
                    ver |= 1 << i
                if r.get("robust"):
                    robust |= 1 << i
        ph = d.get("physical", {})
        rows.append([d["technology"], d.get("vdd"), d.get("family"), mask, 1 if (ph.get("drc") and ph.get("lvs")) else 0, robust, ver])
    return rows


def git_head(path: Path) -> str | None:
    try:
        return subprocess.run(["git", "-C", str(path), "rev-parse", "HEAD"], capture_output=True,
                              text=True, check=True).stdout.strip() or None
    except Exception:  # noqa: BLE001
        return None


def git_date(path: Path, rev: str = "HEAD") -> str | None:
    try:
        return subprocess.run(["git", "-C", str(path), "show", "-s", "--format=%cI", rev], capture_output=True,
                              text=True, check=True).stdout.strip() or None
    except Exception:  # noqa: BLE001
        return None


def git_clean(path: Path) -> bool:
    try:
        return subprocess.run(["git", "-C", str(path), "status", "--porcelain"], capture_output=True,
                              text=True, check=True).stdout.strip() == ""
    except Exception:  # noqa: BLE001
        return False


PACK_SCHEMA_VERSION = "pack-sha1-v3"


def source_cache_key(cfg: dict, src: dict, commit: str | None, docs: Path | None = None) -> str | None:
    if not commit or commit == "missing":
        return None
    if docs is not None and docs.is_dir() and not git_clean(docs):
        return None
    tools_b = (HUB_ROOT / "tools" / "gdsthumb.py").read_bytes()
    tools_h = hashlib.sha1(tools_b).hexdigest()[:16]
    shard_id = src.get("shard")
    shard_cfg = (cfg.get("shards") or {}).get(shard_id) if shard_id else None
    payload = json.dumps({
        "v": PACK_SCHEMA_VERSION,
        "id": src["id"],
        "commit": commit,
        "src": {k: v for k, v in src.items() if k not in ("commit", "generator_source")},
        "shard": shard_cfg,
        "exclude": cfg.get("exclude", []),
        "tools": tools_h,
    }, sort_keys=True).encode("utf-8")
    return f"{src['id']}-{commit[:12]}-{hashlib.sha1(payload).hexdigest()[:12]}"


def _shard_base(cfg: dict, src: dict, link: bool) -> str:
    shard_id = src.get("shard") if not link else None
    shard_cfg = (cfg.get("shards") or {}).get(shard_id) if shard_id else None
    return shard_cfg.get("base", "") if shard_cfg else ""


def _comp_dst(cfg: dict, src: dict, cid: str, out: Path, link: bool) -> Path:
    shard_id = src.get("shard") if not link else None
    shard_cfg = (cfg.get("shards") or {}).get(shard_id) if shard_id else None
    if shard_cfg and shard_cfg.get("path"):
        shard_root = HUB_ROOT / shard_cfg["path"]
        shard_root.mkdir(parents=True, exist_ok=True)
        (shard_root / ".nojekyll").write_text("")
        return shard_root / "c" / cid
    return out / "c" / cid


def _sync_dir(src_dir: Path, dst_dir: Path):
    dst_dir.mkdir(parents=True, exist_ok=True)
    want = {p.relative_to(src_dir) for p in src_dir.rglob("*") if p.is_file()}
    for p in list(dst_dir.rglob("*")):
        if p.is_file() and p.relative_to(dst_dir) not in want:
            p.unlink()
    for rel in want:
        s, d = src_dir / rel, dst_dir / rel
        if d.is_file() and d.stat().st_size == s.stat().st_size and rel.name.startswith(("_pack_", "_gpack_")):
            continue
        d.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(s, d)


# ----------------------------------------------------------------------------- build
def publish_files(ex: Export, refs: Refs, dst: Path, link: bool, extra_blobs: dict[str, bytes] | None = None) -> tuple[int, int, list[dict]]:
    n = size = bsz = 0
    packs: list[dict] = []
    batch: list[tuple[str, bytes]] = []

    def flush():
        nonlocal n, size, bsz
        if not batch:
            return
        sig = hashlib.sha1()
        for r, b in batch:
            sig.update(r.encode("utf-8") + b"\0")
            if not r.startswith("thumbs/"):
                sig.update(b)
            sig.update(b"\n")
        h = sig.hexdigest()[:16]
        raw = b"{" + b",".join(json.dumps(r).encode() + b":" + b for r, b in batch) + b"}"
        comp_bytes = gzip.compress(raw, compresslevel=6, mtime=0)
        q = dst / f"_pack_{h}.bin"
        q.parent.mkdir(parents=True, exist_ok=True)
        q.write_bytes(comp_bytes)
        packs.append({"id": h, "files": [r for r, _ in batch]})
        batch.clear()
        bsz = 0
        n += 1
        size += len(comp_bytes)

    if extra_blobs:
        for rel, b in sorted(extra_blobs.items()):
            if len(batch) >= 250:
                flush()
            batch.append((rel, b))
        flush()

    for rel in sorted(refs.hosted):
        sp = ex.path(rel)
        if not sp.is_file():
            continue
        if rel.endswith(".json") or rel.endswith(".svg"):
            b = sp.read_bytes().strip()
            if rel.endswith(".svg"):
                b = json.dumps(b.decode("utf-8", errors="replace")).encode("utf-8")
            if batch and bsz + len(b) > 8_000_000:
                flush()
            batch.append((rel, b))
            bsz += len(b)
            continue
        q = dst / rel
        q.parent.mkdir(parents=True, exist_ok=True)
        if q.exists() or q.is_symlink():
            q.unlink()
        if link and ex.origin == "native":
            q.symlink_to(sp.resolve())
        else:
            shutil.copy2(sp, q)
        n += 1
        size += sp.stat().st_size
    flush()
    return n, size, packs


def expand_manifest(ex: Export, source_id: str, rep: Report) -> list[tuple[Export, str | None]]:
    """A source may export several components: docs/hub/component.json is then a manifest
    {"schema", "id": <source id>, "group": "<nav group label>", "components": ["hub/<x>/component.json", ...]}.
    Each listed component is a full component whose id starts with "<source id>-"."""
    m = ex.comp
    if "components" not in m:
        return [(ex, None)]
    if m.get("schema") != SCHEMA:
        rep.err(f'manifest "schema" must be "{SCHEMA}"')
    if m.get("id") != source_id:
        rep.err(f'manifest id {m.get("id")!r} != sources.json id {source_id!r}')
    out, seen = [], set()
    for rel in m.get("components") or []:
        p = ex.path(rel)
        try:
            sub = json.loads(p.read_text())
        except Exception as e:  # noqa: BLE001
            rep.err(f"manifest entry {rel}: cannot read ({e})")
            continue
        sid = sub.get("id", "")
        if not str(sid).startswith(f"{source_id}-"):
            rep.err(f"manifest entry {rel}: component id {sid!r} must start with '{source_id}-'")
            continue
        if sid in seen:
            rep.err(f"manifest: duplicate component id {sid!r}")
            continue
        seen.add(sid)
        out.append((Export(sid, ex.docs, ex.hubdir, sub, ex.origin), m.get("group")))
    if not out:
        rep.err("manifest lists no components")
    return out


def build_one(cfg, src, ex: Export, group, commit, out, link, cache_dir, jobs, catalog, build_info, gha,
              commit_date: str | None = None) -> tuple[bool, int, dict | None]:
    cid = ex.cid
    rep = Report(cid)
    exclude = cfg.get("exclude", [])
    if group is None and ex.comp.get("id") != src["id"]:
        rep.err(f'component.json id {ex.comp.get("id")!r} != sources.json id {src["id"]!r}')
    refs = validate(ex, rep, exclude)
    if rep.errors:
        rep.print()
        print(f"[ERR] {cid}: skipped ({len(rep.errors)} errors)")
        if gha:
            print(f"::error title=hub component '{cid}' not published::" + " | ".join(rep.errors[:5]).replace("\n", " "))
        return False, 0, None
    shard_base = _shard_base(cfg, src, link)
    comp = normalize(ex, src, commit, shard_base=shard_base, commit_date=commit_date)
    dst = _comp_dst(cfg, src, cid, out, link)
    if dst.exists():
        shutil.rmtree(dst)
    comp["thumbs"], thumb_blobs, raw_thumbs = render_thumbs(ex, refs, cache_dir, rep, jobs)
    nt = len(thumb_blobs)
    nfiles, size, packs = publish_files(ex, refs, dst, link, extra_blobs=thumb_blobs)
    if packs:
        comp["packs"] = packs
    for d in comp["designs"]:
        th = (d.get("files") or {}).get("thumbnail")
        if th and not str(th).lower().endswith(".svg") and th not in raw_thumbs:
            tp = ex.path(th)
            if tp.is_file():
                raw_thumbs[th] = tp.read_bytes()
    tech_order = list((cfg.get("technologies") or {}).keys())
    gallery, gsize = build_gallery_packs(comp, dst, raw_thumbs, tech_order, jobs, rep=rep,
                                         allowed_techs=set(tech_order) or None)
    comp["gallery"] = gallery
    size += gsize
    nfiles += len(gallery["packs"])
    mb = size / 1e6
    comp["size_mb"] = round(mb, 1)
    comp["group"] = group
    comp["source"] = src["id"]
    if mb > cfg.get("component_budget_mb", 1e9):
        rep.warn(f"hosted size {mb:.0f} MB exceeds the per-component budget of {cfg.get('component_budget_mb')} MB")
        if gha:
            print(f"::warning title=hub component '{cid}' over size budget::{mb:.0f} MB")
    comp_path = out / "data" / "components" / f"{cid}.json"
    comp_path.write_text(json.dumps(comp, separators=(",", ":"), ensure_ascii=False))
    cat_item = {
        "id": cid, "name": comp["name"], "title": comp["title"], "summary": comp.get("summary", ""),
        "group": group, "source": src["id"],
        "repo": comp.get("repo"), "commit": commit, "commit_date": comp.get("commit_date"), "origin": ex.origin,
        "generated": comp.get("generated"), "size_mb": comp["size_mb"],
        "families": [{"id": f["id"], "label": f["label"]} for f in comp.get("families", []) or []],
        "pages": [{"id": p["id"], "title": p["title"]} for p in comp.get("pages") or []],
        "rows": compact_rows(comp),
    }
    _apply_generator_source(src, cid, comp, cat_item)
    _sanitize_component_glyphs(comp, cat_item)
    catalog["components"].append(cat_item)
    b_info = {"repo": src.get("repo"), "source": src["id"], "commit": commit, "commit_date": comp.get("commit_date"),
              "origin": ex.origin, "designs": len(comp["designs"]), "pages": len(comp.get("pages") or []),
              "hosted_files": nfiles, "thumbnails": nt, "gallery_items": len(gallery["items"]),
              "gallery_mb": round(gsize / 1e6, 2), "size_mb": comp["size_mb"]}
    build_info["sources"][cid] = b_info
    rep.print()
    log_msg = (f"[OK] {cid}: {len(comp['designs'])} designs, {len(comp.get('pages') or [])} pages, "
               f"{nfiles} hosted files + {nt} thumbnails + {len(gallery['items'])} gallery ({gsize / 1e6:.1f} MB), {mb:.1f} MB, origin={ex.origin}")
    print(log_msg)
    return True, size, {"cid": cid, "size": size, "catalog_item": cat_item, "build_info": b_info, "log": log_msg}


def link_hierarchy(out: Path, catalog: dict):
    """Resolve design-level `uses` across components, build reverse `used_by`, and the component graph."""
    aliases = {"aux-cml_ro": "aux-ro", "aux-cml_dco_vco": "aux-dco_vco"}
    allowed_techs = set((catalog.get("technologies") or {}).keys())
    comps = {}
    for c in catalog["components"]:
        f = out / "data" / "components" / f"{c['id']}.json"
        comp = json.loads(f.read_text())
        if allowed_techs:
            t_def = comp.get("technology")
            comp["designs"] = [d for d in comp["designs"] if (d.get("technology") or t_def) in allowed_techs]
            c["rows"] = [r for r in c.get("rows", []) if r[0] in allowed_techs]
        comps[c["id"]] = (f, comp)
    groups = {}
    for cid, (_, comp) in comps.items():
        if comp.get("group"):
            groups.setdefault(comp.get("source"), []).append(cid)
        for b in comp.get("builds_on") or []:
            if b.get("id") in aliases:
                b["id"] = aliases[b["id"]]
    titles = {cid: {d["id"]: d["title"] for d in comp["designs"]} for cid, (_, comp) in comps.items()}
    for cid, (_, comp) in comps.items():
        for d in comp["designs"]:
            for u in d.get("uses") or []:
                if u.get("component") in aliases:
                    u["component"] = aliases[u["component"]]
                to = u.get("component")
                if to not in comps and to in groups:
                    tid = u.get("design")
                    matches = [sub for sub in groups[to] if tid in titles[sub]]
                    if len(matches) == 1:
                        u["component"] = matches[0]
                    elif len(matches) > 1:
                        print(f"  [warn] {cid}/{d['id']}: uses collection {to}/{tid} matching multiple sub-components {matches}; picking {matches[0]}")
                        u["component"] = matches[0]
    edges = {}   # (from, to) -> {roles:set, users:set, targets:set, declared:bool}
    dangling = 0
    for cid, (_, comp) in comps.items():
        used_cids = {u.get("component") for d in comp["designs"] for u in d.get("uses") or [] if u.get("component") in comps}
        for b in comp.get("builds_on") or []:
            if b["id"] in comps:
                targets = [b["id"]]
            else:
                grp = groups.get(b["id"], [])
                targets = [t for t in grp if t in used_cids] or grp
            for to in targets:
                e = edges.setdefault((cid, to), {"roles": set(), "users": set(), "targets": set(), "declared": False})
                e["declared"] = True
                if b.get("role") and (b["id"] in comps or not any(u.get("component") == to and u.get("role") for d in comp["designs"] for u in d.get("uses") or [])):
                    e["roles"].add(b["role"])
        for d in comp["designs"]:
            for u in d.get("uses") or []:
                to, tid = u.get("component"), u.get("design")
                if to not in comps or tid not in titles[to]:
                    dangling += 1
                    if dangling <= 12:
                        print(f"  [warn] {cid}/{d['id']}: uses {to}/{tid} which is not in the hub")
                    u["missing"] = True
                    continue
                u["title"] = titles[to][tid]
                u["component_name"] = comps[to][1]["name"]
                tgt = comps[to][1].setdefault("used_by", {}).setdefault(tid, [])
                tgt.append({"component": cid, "component_name": comp["name"], "design": d["id"], "title": d["title"], "role": u.get("role")})
                e = edges.setdefault((cid, to), {"roles": set(), "users": set(), "targets": set(), "declared": False})
                e["users"].add(d["id"]); e["targets"].add(tid)
                if u.get("role"):
                    e["roles"].add(u["role"])
    if dangling > 12:
        print(f"  [warn] ... {dangling} unresolved cross-component uses in total")
    for cid, (f, comp) in comps.items():
        comp["builds_on_resolved"] = [{"id": to, "roles": sorted(e["roles"]), "users": len(e["users"]), "targets": len(e["targets"])}
                                      for (fr, to), e in sorted(edges.items()) if fr == cid]
        comp["used_in"] = [{"id": fr, "roles": sorted(e["roles"]), "users": len(e["users"]), "targets": len(e["targets"])}
                           for (fr, to), e in sorted(edges.items()) if to == cid]
        f.write_text(json.dumps(comp, separators=(",", ":"), ensure_ascii=False))
    catalog["graph"] = [{"from": fr, "to": to, "roles": sorted(e["roles"]), "users": len(e["users"]), "targets": len(e["targets"])}
                        for (fr, to), e in sorted(edges.items())]
    if catalog["graph"]:
        print(f"hierarchy: {len(catalog['graph'])} component edges, "
              f"{sum(e['users'] for e in catalog['graph'])} design-level reuse links")


def link_foundations(cfg: dict, catalog: dict):
    """Bottom tier of the block hierarchy: technology-level foundations (PDK primitive devices, standard
    cells) declared in sources.json `foundations`, with the components that build on them.
    `used_by` keys are component ids or source ids (a source id covers every component of a collection;
    a component id given as well overrides that role)."""
    built = {c["id"] for c in catalog["components"]}
    configured = {s["id"] for s in cfg.get("components") or []}
    by_source: dict[str, list[str]] = {}
    for c in catalog["components"]:
        by_source.setdefault(c["source"], []).append(c["id"])
    tiers = []
    for f in cfg.get("foundations") or []:
        roles: dict[str, str] = {}
        used = f.get("used_by") or {}
        for key, role in used.items():            # collections first …
            if key not in built:
                for cid in by_source.get(key, []):
                    roles[cid] = role
        for key, role in used.items():            # … then single components override
            if key in built:
                roles[key] = role
        # a key of a source left out of this build (`--only`, `preview`) is fine; warn only about typos
        unknown = [k for k in used if k not in built and k not in by_source and k not in configured
                   and not any(k.startswith(f"{s}-") and s not in by_source for s in configured)]
        if unknown:
            print(f"  [warn] foundation {f.get('id')}: used_by names no component of this build "
                  f"(a typo, or not exported yet): {', '.join(unknown)}")
        users = [{"component": c["id"], "role": roles[c["id"]]} for c in catalog["components"] if c["id"] in roles]
        tiers.append({k: f[k] for k in ("id", "name", "title", "technology") if k in f} | {"users": users})
    catalog["foundations"] = tiers
    if tiers:
        print("foundations: " + ", ".join(f"{t['name']} <- {len(t['users'])} component{'' if len(t['users']) == 1 else 's'}" for t in tiers))


def _score_layout_thumb(blob: bytes, w: int, h: int) -> float | None:
    """Score a layout gallery JPEG for Summary card presentation (0..1, higher is better).

    Favors structured, symmetrical, balanced, colorful, near-square IC layouts that fill
    the frame cleanly, while penalizing dim wireframes, L-shaped empty voids, extreme
    aspect ratios, flat 1x1 blobs, and pure 1D stripes.
    """
    try:
        from PIL import Image, ImageFilter
    except ImportError:
        return None
    try:
        with Image.open(io.BytesIO(blob)) as im0:
            im0.draft("RGB", (64, 64))
            im = im0.convert("RGB")
            iw, ih = im.size
            if iw < 4 or ih < 4:
                return 0.0
            corners = (
                im.getpixel((0, 0)),
                im.getpixel((iw - 1, 0)),
                im.getpixel((0, ih - 1)),
                im.getpixel((iw - 1, ih - 1)),
            )
            bg_r = sorted(c[0] for c in corners)[1]
            bg_g = sorted(c[1] for c in corners)[1]
            bg_b = sorted(c[2] for c in corners)[1]

            n = 32
            im_n = im.resize((n, n), Image.Resampling.BILINEAR)
            px = im_n.tobytes()
            bpx = im_n.filter(ImageFilter.BoxBlur(1)).tobytes()
    except Exception:  # noqa: BLE001
        return None

    min_x, max_x = n, -1
    min_y, max_y = n, -1
    n_act = 0
    sum_lum = 0.0
    sum_sat = 0.0
    q_cnt = [0, 0, 0, 0]
    c9_cnt = [0] * 9
    hue_bins = [0] * 10
    rgb_quant: dict[tuple[int, int, int], int] = {}
    lum_full = [0.0] * (n * n)

    half = n // 2
    t1, t2 = n // 3, (2 * n) // 3
    for y in range(n):
        ry = y * n
        qy = 0 if y < half else 2
        cy = 0 if y < t1 else (3 if y < t2 else 6)
        for x in range(n):
            i3 = (ry + x) * 3
            r, g, b = px[i3], px[i3 + 1], px[i3 + 2]
            lum = 0.299 * r + 0.587 * g + 0.114 * b
            lum_full[ry + x] = lum
            d_bg = max(abs(r - bg_r), abs(g - bg_g), abs(b - bg_b))
            mx = r if r >= g and r >= b else (g if g >= b else b)
            mn = r if r <= g and r <= b else (g if g <= b else b)
            sat = mx - mn
            if d_bg >= 28 and (mx >= 52 or sat >= 26):
                n_act += 1
                if x < min_x:
                    min_x = x
                if x > max_x:
                    max_x = x
                if y < min_y:
                    min_y = y
                if y > max_y:
                    max_y = y
                sum_lum += lum
                sum_sat += sat
                q_cnt[qy + (0 if x < half else 1)] += 1
                c9_cnt[cy + (0 if x < t1 else (1 if x < t2 else 2))] += 1
                if sat < 24:
                    hue_bins[8 if lum > 130 else 9] += 1
                else:
                    if mx == r:
                        hue = ((g - b) / sat) % 6.0
                    elif mx == g:
                        hue = (b - r) / sat + 2.0
                    else:
                        hue = (r - g) / sat + 4.0
                    hue_bins[int(hue * (8.0 / 6.0)) % 8] += 1
                qk = (r >> 5, g >> 5, b >> 5)
                rgb_quant[qk] = rgb_quant.get(qk, 0) + 1

    total = n * n
    fill = n_act / total
    if n_act < 24 or max_x <= min_x + 2 or max_y <= min_y + 2:
        return 0.0

    # Spatial balance across quadrants, 3x3 cells, and tight foreground bbox
    quad_min = min(c / (half * half) for c in q_cnt)
    c9_size = (n / 3.0) * (n / 3.0)
    c9_fracs = sorted(c / c9_size for c in c9_cnt)
    cell9_low = 0.5 * (c9_fracs[0] + c9_fracs[1])
    bw = max_x - min_x + 1
    bh = max_y - min_y + 1
    bbox_cov = (bw * bh) / total
    n_crop = bw * bh

    # Macro symmetry: H, V, and 180-deg Pearson correlation on blurred RGB inside active bbox
    sym_h_sum = sym_v_sum = sym_r_sum = 0.0
    for ch in range(3):
        vals = [bpx[(y * n + x) * 3 + ch] for y in range(min_y, max_y + 1) for x in range(min_x, max_x + 1)]
        mu = sum(vals) / n_crop
        var = sum((v - mu) * (v - mu) for v in vals) / n_crop
        if var < 25.0:
            continue
        cov_h = cov_v = cov_r = 0.0
        for yy in range(bh):
            ro = yy * bw
            rv = (bh - 1 - yy) * bw
            for xx in range(bw):
                v = vals[ro + xx] - mu
                cov_h += v * (vals[ro + bw - 1 - xx] - mu)
                cov_v += v * (vals[rv + xx] - mu)
                cov_r += v * (vals[rv + bw - 1 - xx] - mu)
        denom = n_crop * var
        sym_h_sum += cov_h / denom
        sym_v_sum += cov_v / denom
        sym_r_sum += cov_r / denom
    sym_h = max(0.0, sym_h_sum / 3.0)
    sym_v = max(0.0, sym_v_sum / 3.0)
    sym_r = max(0.0, sym_r_sum / 3.0)
    sym_score = min(1.0, max(sym_h, sym_v, 0.85 * sym_r) * 0.76 + min(sym_h, sym_v) * 0.30)

    # Rectilinear alignment: variance explained by aligned row + column projections
    l_crop = [lum_full[y * n + x] for y in range(min_y, max_y + 1) for x in range(min_x, max_x + 1)]
    l_mu = sum(l_crop) / n_crop
    l_var = sum((v - l_mu) ** 2 for v in l_crop) / n_crop
    if l_var > 9.0:
        row_means = [sum(l_crop[yy * bw:(yy + 1) * bw]) / bw for yy in range(bh)]
        col_means = [sum(l_crop[yy * bw + xx] for yy in range(bh)) / bh for xx in range(bw)]
        r_var = sum((rm - l_mu) ** 2 for rm in row_means) / bh
        c_var = sum((cm - l_mu) ** 2 for cm in col_means) / bw
        rect_align = min(1.0, (r_var + c_var) / l_var)
    else:
        rect_align = 0.0

    # 2D interior structural detail (penalizes plain 1x1 blobs, 1D stripes, and muddy meshes)
    pad_x = max(1, bw // 10)
    pad_y = max(1, bh // 10)
    ix0, ix1 = min_x + pad_x, max_x - pad_x
    iy0, iy1 = min_y + pad_y, max_y - pad_y
    gx_sum = gy_sum = g_cnt = 0.0
    if ix1 > ix0 + 1 and iy1 > iy0 + 1:
        for y in range(iy0, iy1):
            ry = y * n
            ry1 = (y + 1) * n
            for x in range(ix0, ix1):
                i0 = (ry + x) * 3
                ir = (ry + x + 1) * 3
                id_ = (ry1 + x) * 3
                gx_sum += abs(px[i0] - px[ir]) + abs(px[i0 + 1] - px[ir + 1]) + abs(px[i0 + 2] - px[ir + 2])
                gy_sum += abs(px[i0] - px[id_]) + abs(px[i0 + 1] - px[id_ + 1]) + abs(px[i0 + 2] - px[id_ + 2])
                g_cnt += 1.0
    if g_cnt > 0:
        gx_m = (gx_sum / g_cnt) / 3.0
        gy_m = (gy_sum / g_cnt) / 3.0
        detail_2d = 0.65 * min(1.0, min(gx_m, gy_m) / 24.0) + 0.35 * min(1.0, 0.5 * (gx_m + gy_m) / 32.0)
    else:
        detail_2d = 0.0

    # Clarity, color diversity, and anti-monotone factor
    mean_lum = sum_lum / n_act
    mean_sat = sum_sat / n_act
    clarity = min(1.0, mean_lum / 105.0) * 0.55 + min(1.0, mean_sat / 95.0) * 0.45

    ent = 0.0
    for cnt in hue_bins:
        if cnt > 0:
            p = cnt / n_act
            ent -= p * math.log2(p)
    color_div = min(1.0, ent / 2.2)

    dom_frac = max(rgb_quant.values()) / n_act
    non_monotone = 1.0 if dom_frac <= 0.48 else max(0.30, 1.0 - (dom_frac - 0.48) * 1.6)

    # Aspect ratio fit for the Summary card thumbnail box (~144x126, near-square landscape)
    ratio = max(w / h, h / w)
    if ratio <= 1.25:
        aspect_score = 1.0
    elif ratio <= 1.50:
        aspect_score = 1.0 - 0.28 * (ratio - 1.25) / 0.25
    elif ratio <= 2.20:
        aspect_score = max(0.05, 0.72 - 0.67 * (ratio - 1.50) / 0.70)
    else:
        aspect_score = 0.0
    if w >= h and ratio <= 1.35:
        aspect_score = min(1.0, aspect_score + 0.02)

    fill_s = min(1.0, fill / 0.68) if fill <= 0.96 else max(0.65, 1.0 - (fill - 0.96) * 5.0)
    balance_s = (
        0.45 * min(1.0, quad_min / 0.55)
        + 0.35 * min(1.0, cell9_low / 0.45)
        + 0.20 * min(1.0, bbox_cov / 0.82)
    )

    score = (
        0.24 * sym_score
        + 0.20 * balance_s
        + 0.13 * detail_2d
        + 0.12 * aspect_score
        + 0.11 * rect_align
        + 0.10 * fill_s
        + 0.06 * clarity
        + 0.04 * color_div
    ) * non_monotone

    if fill < 0.35:
        score *= (fill / 0.35) ** 1.5
    if quad_min < 0.15:
        score *= 0.75 + 0.25 * (quad_min / 0.15)
    if aspect_score == 0.0:
        score *= 0.35
    return score


def _find_local_gallery_pack(cfg: dict, out: Path, cid: str, pack_name: str) -> Path | None:
    """Locate a component's gallery pack locally (build output or checked-out shard)."""
    candidates = [out / "c" / cid / pack_name]
    for sh in (cfg.get("shards") or {}).values():
        if sh.get("path"):
            candidates.append(HUB_ROOT / sh["path"] / "c" / cid / pack_name)
    for p in candidates:
        if p.is_file():
            return p
    return None


SUMMARY_THUMB_TECH = "gf180mcuD"


def _pick_summary_thumb(
    comp: dict,
    cfg: dict | None = None,
    out: Path | None = None,
    cid: str = "",
) -> tuple[dict, str, int, int, int, int, bytes | None] | None:
    """Pick one visually structured, symmetrical, clean, well-proportioned GF180 layout from comp['gallery']."""
    gal = comp.get("gallery") or {}
    packs = gal.get("packs") or []
    items = gal.get("items") or {}
    if not packs or not items:
        return None
    designs_by_id = {d.get("id"): d for d in (comp.get("designs") or []) if d.get("id")}
    comp_tech = comp.get("technology") or ""

    cands = []
    for idx, (did, entry) in enumerate(items.items()):
        if not isinstance(entry, (list, tuple)) or len(entry) < 5:
            continue
        pidx, off, length, w, h = entry[0], entry[1], entry[2], entry[3], entry[4]
        if pidx < 0 or pidx >= len(packs) or length <= 0 or w <= 0 or h <= 0:
            continue
        d = designs_by_id.get(did) or {"id": did, "title": did}
        tech = d.get("technology") or comp_tech
        phys = d.get("physical") or {}
        clean = 1 if (phys.get("drc") and phys.get("lvs")) else 0
        res = d.get("results") or {}
        robust = 1 if any(isinstance(res.get(st), dict) and res[st].get("robust") for st in STAGES) else 0
        aspect = max(w / h, h / w)
        cands.append((tech == SUMMARY_THUMB_TECH, clean, aspect <= 2.2, robust, aspect, d, int(pidx), int(off), int(length), int(w), int(h), idx))
    if not cands:
        return None

    gf_cands = [x for x in cands if x[0]]
    pool = gf_cands if gf_cands else cands
    clean_cands = [x for x in pool if x[1] == 1]
    if clean_cands:
        pool = clean_cands
    good_asp = [x for x in pool if x[2]]
    if good_asp:
        pool = good_asp

    # Stratify large galleries across (technology, family) so every family/aspect is sampled evenly
    max_eval = 450
    if len(pool) > max_eval:
        by_grp: dict[tuple[str, str], list] = {}
        for x in pool:
            d = x[5]
            by_grp.setdefault((d.get("technology") or "", d.get("family") or ""), []).append(x)
        per_grp = max(6, max_eval // max(1, len(by_grp)))
        sampled = []
        for key in sorted(by_grp):
            lst = by_grp[key]
            lst.sort(key=lambda x: (round(x[4], 2), x[8], x[11]))
            if len(lst) <= per_grp:
                sampled.extend(lst)
            else:
                step = len(lst) / per_grp
                for i in range(per_grp):
                    sampled.append(lst[int(i * step)])
        pool = sampled

    # Image-based visual quality scoring when packs are readable and Pillow is installed
    can_score = False
    if cfg is not None and out is not None and cid:
        try:
            import PIL.Image  # noqa: F401
            can_score = True
        except ImportError:
            can_score = False

    if can_score and cfg is not None and out is not None:
        by_pack: dict[int, list] = {}
        for x in pool:
            by_pack.setdefault(x[6], []).append(x)

        local_packs = {pidx: _find_local_gallery_pack(cfg, out, cid, packs[pidx]) for pidx in by_pack}
        has_local = any(p is not None for p in local_packs.values())

        best_vis = None
        best_vis_score = (-1.0, -1)
        gpack_cache: dict = {}
        remote_packs_used = 0
        # If no local packs exist, inspect at most 2 remote packs (picking the packs with the squarest items)
        pack_order = sorted(
            by_pack.keys(),
            key=lambda pi: (0 if local_packs[pi] is not None else 1, min(x[4] for x in by_pack[pi]), pi),
        )
        for pidx in pack_order:
            pname = packs[pidx]
            lp = local_packs[pidx]
            lst = by_pack[pidx]
            if lp is not None:
                try:
                    with lp.open("rb") as fh:
                        for x in lst:
                            _, _, _, robust, _, d, _, off, length, w, h, idx = x
                            fh.seek(off)
                            blob = fh.read(length)
                            if len(blob) != length or blob[:2] != b"\xff\xd8":
                                continue
                            sc = _score_layout_thumb(blob, w, h)
                            if sc is None:
                                continue
                            key = (sc + (0.015 if robust else 0.0), -idx)
                            if key > best_vis_score:
                                best_vis_score = key
                                best_vis = (d, pname, off, length, w, h, blob)
                except OSError:
                    continue
            elif not has_local and remote_packs_used < 2:
                remote_packs_used += 1
                for x in lst[:60]:
                    _, _, _, robust, _, d, _, off, length, w, h, idx = x
                    blob = _read_gallery_slice_cached(cfg, comp, cid, out, pname, off, length, gpack_cache)
                    if not blob:
                        continue
                    sc = _score_layout_thumb(blob, w, h)
                    if sc is None:
                        continue
                    key = (sc + (0.015 if robust else 0.0), -idx)
                    if key > best_vis_score:
                        best_vis_score = key
                        best_vis = (d, pname, off, length, w, h, blob)
        if best_vis is not None:
            return best_vis

    # Metadata fallback if Pillow or pack files are unavailable
    best_x = max(pool, key=lambda x: (1 if x[0] else 0, x[1], 1 if x[2] else 0, round(-x[4], 2), x[3], min(x[8], 60000), -x[11]))
    return (best_x[5], packs[best_x[6]], best_x[7], best_x[8], best_x[9], best_x[10], None)


def _read_gallery_slice(cfg: dict, comp: dict, cid: str, out: Path, pack_name: str, off: int, length: int) -> bytes | None:
    """Read [off:off+length] from local gallery pack or via HTTP Range from shard."""
    p = _find_local_gallery_pack(cfg, out, cid, pack_name)
    if p is not None:
        try:
            with p.open("rb") as fh:
                fh.seek(off)
                blob = fh.read(length)
            if len(blob) == length and blob[:2] == b"\xff\xd8":
                return blob
        except OSError:
            pass
    base = comp.get("base") or ""
    if base.startswith("/hub-gemini4-assets-1/"):
        base = "https://aicdb.github.io" + base
    if base.startswith(("http://", "https://")):
        url = base.rstrip("/") + "/" + urllib.parse.quote(pack_name)
        req = urllib.request.Request(url, headers={"Range": f"bytes={off}-{off + length - 1}"})
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                blob = resp.read()
            if len(blob) >= length and blob[:2] == b"\xff\xd8":
                return blob[:length]
        except Exception:
            pass
    return None


def _extract_one_summary_thumb(args: tuple[dict, Path, str]) -> tuple[str, dict, bytes] | None:
    """Worker for extract_summary_thumbs: pick and return (cid, example_thumb_meta, jpeg_bytes)."""
    cfg, out, cid = args
    cpath = out / "data" / "components" / f"{cid}.json"
    if not cpath.is_file():
        return None
    try:
        comp = json.loads(cpath.read_text())
    except Exception:  # noqa: BLE001
        return None
    picked = _pick_summary_thumb(comp, cfg=cfg, out=out, cid=cid)
    if not picked:
        return None
    d, pack_name, off, length, w, h, blob = picked
    if not blob:
        blob = _read_gallery_slice(cfg, comp, cid, out, pack_name, off, length)
    if not blob:
        return None
    meta = {
        "path": f"data/summary_thumbs/{cid}.jpg",
        "design_id": d.get("id", ""),
        "title": d.get("title") or d.get("id", ""),
        "tech": d.get("technology") or comp.get("technology") or "",
        "w": w,
        "h": h,
    }
    return cid, meta, blob


def extract_summary_thumbs(cfg: dict, out: Path, catalog: dict, link: bool = False, jobs: int = 1):
    """Extract 1 representative, visually structured layout JPEG per component into data/summary_thumbs/<cid>.jpg."""
    thumb_dir = out / "data" / "summary_thumbs"
    thumb_dir.mkdir(parents=True, exist_ok=True)
    by_cid = {}
    tasks = []
    for cat_item in catalog.get("components", []):
        cid = cat_item.get("id")
        if cid:
            by_cid[cid] = cat_item
            tasks.append((cfg, out, cid))

    results = []
    if len(tasks) >= 4 and jobs > 1:
        with cf.ProcessPoolExecutor(max_workers=min(max(1, jobs), len(tasks))) as pool:
            results = list(pool.map(_extract_one_summary_thumb, tasks))
    else:
        results = [_extract_one_summary_thumb(t) for t in tasks]

    ok_cnt = 0
    for res in results:
        if not res:
            continue
        cid, meta, blob = res
        (thumb_dir / f"{cid}.jpg").write_bytes(blob)
        by_cid[cid]["example_thumb"] = meta
        ok_cnt += 1
    print(f"summary_thumbs: {ok_cnt}/{len(catalog.get('components', []))} extracted")


def _read_pack_member(cfg: dict, comp: dict, cid: str, out: Path, rel_path: str, pack_cache: dict):
    """Read a member from a component's gzipped JSON pack (local build, local shard, or remote shard)."""
    if not rel_path:
        return None
    pack_id = None
    for pk in comp.get("packs") or []:
        files = pk.get("files") if isinstance(pk, dict) else pk
        if files and rel_path in files:
            pack_id = pk.get("id") if isinstance(pk, dict) else None
            break
    if pack_id is None:
        return None
    pack_name = f"_pack_{pack_id}.bin"
    ckey = (cid, pack_name)
    if ckey not in pack_cache:
        raw_bytes = None
        candidates = [out / "c" / cid / pack_name]
        for sh in (cfg.get("shards") or {}).values():
            if sh.get("path"):
                candidates.append(HUB_ROOT / sh["path"] / "c" / cid / pack_name)
        for p in candidates:
            if p.is_file():
                try:
                    raw_bytes = p.read_bytes()
                    break
                except OSError:
                    pass
        if raw_bytes is None:
            base = comp.get("base") or ""
            if base.startswith("/hub-gemini4-assets-1/"):
                base = "https://aicdb.github.io" + base
            if base.startswith(("http://", "https://")):
                url = base.rstrip("/") + "/" + urllib.parse.quote(pack_name)
                try:
                    with urllib.request.urlopen(url, timeout=30) as resp:
                        raw_bytes = resp.read()
                except Exception:  # noqa: BLE001
                    raw_bytes = None
        if raw_bytes is None:
            pack_cache[ckey] = None
        else:
            try:
                pack_cache[ckey] = json.loads(gzip.decompress(raw_bytes))
            except Exception:  # noqa: BLE001
                pack_cache[ckey] = None
    pk_dict = pack_cache.get(ckey)
    return pk_dict.get(rel_path) if isinstance(pk_dict, dict) else None


def _image_dims_from_bytes(blob: bytes) -> tuple[int, int]:
    """Return (width, height) for WebP/JPEG/PNG bytes without requiring Pillow."""
    try:
        from PIL import Image
        import io
        with Image.open(io.BytesIO(blob)) as im:
            return int(im.width), int(im.height)
    except Exception:  # noqa: BLE001
        pass
    # Minimal VP8 / VP8L / VP8X WebP parser fallback
    if len(blob) >= 30 and blob[:4] == b"RIFF" and blob[8:12] == b"WEBP":
        chunk = blob[12:16]
        if chunk == b"VP8X" and len(blob) >= 30:
            w = 1 + int.from_bytes(blob[24:27], "little")
            h = 1 + int.from_bytes(blob[27:30], "little")
            return w, h
        if chunk == b"VP8 " and len(blob) >= 30 and blob[23:26] == b"\x9d\x01\x2a":
            w = int.from_bytes(blob[26:28], "little") & 0x3FFF
            h = int.from_bytes(blob[28:30], "little") & 0x3FFF
            return w, h
        if chunk == b"VP8L" and len(blob) >= 25:
            b0, b1, b2, b3 = blob[21], blob[22], blob[23], blob[24]
            w = 1 + (((b1 & 0x3F) << 8) | b0)
            h = 1 + (((b3 & 0x0F) << 10) | (b2 << 2) | ((b1 & 0xC0) >> 6))
            return w, h
    return 720, 720


def _walk_detail_charts(blocks) -> list[dict]:
    out: list[dict] = []
    for b in blocks or []:
        if not isinstance(b, dict):
            continue
        t = b.get("type")
        if t == "chart":
            out.append(b)
        elif t == "section":
            out.extend(_walk_detail_charts(b.get("blocks")))
        elif t == "tabs":
            for tab in b.get("tabs") or []:
                out.extend(_walk_detail_charts(tab.get("blocks")))
    return out


def _downsample_xy(xs: list, ys: list, max_pts: int = 220) -> tuple[list[float], list[float]]:
    """Cleanly downsample numeric (x, y) series preserving sharp edges and extrema."""
    pts = [(float(x), float(y)) for x, y in zip(xs, ys) if _is_num(x) and _is_num(y)]
    n = len(pts)
    if n <= max_pts:
        return [round(p[0], 4) for p in pts], [round(p[1], 4) for p in pts]
    buckets = max(1, (max_pts - 2) // 2)
    out_pts = [pts[0]]
    span = (n - 2) / buckets
    for b in range(buckets):
        i0 = 1 + int(b * span)
        i1 = 1 + int((b + 1) * span)
        seg = pts[i0:max(i0 + 1, i1)]
        if not seg:
            continue
        lo_idx = min(range(len(seg)), key=lambda k: seg[k][1])
        hi_idx = max(range(len(seg)), key=lambda k: seg[k][1])
        if lo_idx == hi_idx:
            out_pts.append(seg[lo_idx])
        elif lo_idx < hi_idx:
            out_pts.append(seg[lo_idx])
            out_pts.append(seg[hi_idx])
        else:
            out_pts.append(seg[hi_idx])
            out_pts.append(seg[lo_idx])
    out_pts.append(pts[-1])
    return [round(p[0], 4) for p in out_pts], [round(p[1], 4) for p in out_pts]


# Curated high-ENOB, visually dense, diverse, DRC+LVS-clean & PVT-robust verified TI -> SAR -> Switch chains
_CURATED_HOME_CHAINS = [
    ("ti4_direct_3v3_12b_hs",  "12b MIM · 3.3 V · 4-Way 8 MS/s"),
    ("mp5_direct_1v8_12b_hs",  "12b MIM · 1.8 V · 5-Way 6.25 MS/s"),
    ("mp7_direct_1v8_10b_hs",  "10b MOM · 1.8 V · 7-Way 14 MS/s"),
    ("mp5_direct_3v3_10b_hs",  "10b MOM · 3.3 V · 5-Way 17.5 MS/s"),
    ("mp7_direct_1v8_8b_hs",   "8b MOM · 1.8 V · 7-Way 17.5 MS/s"),
    ("ti8_hier_3v3_8b_hs",     "8b MOM · 3.3 V · 8-Way 32 MS/s"),
]


def _pick_home_story_candidates(sw_comp: dict, sar_comp: dict, ti_comp: dict, limit: int = 6):
    """Resolve curated verified TI -> SAR -> Switch candidate chains (with automatic fallback)."""
    sar_by_id = {d["id"]: d for d in sar_comp.get("designs") or [] if d.get("id")}
    sw_by_id = {d["id"]: d for d in sw_comp.get("designs") or [] if d.get("id")}
    ti_by_id = {d["id"]: d for d in ti_comp.get("designs") or [] if d.get("id")}

    def resolve_chain(ti_d):
        u_sar = next((u for u in (ti_d.get("uses") or []) if u.get("component") == "sar" and u.get("design") in sar_by_id), None)
        if not u_sar:
            return None
        sar_d = sar_by_id[u_sar["design"]]
        u_sw = next((u for u in (sar_d.get("uses") or []) if u.get("component") == "switch" and u.get("design") in sw_by_id), None)
        if not u_sw:
            return None
        sw_d = sw_by_id[u_sw["design"]]
        if not (ti_d.get("detail") and sar_d.get("detail") and sw_d.get("detail")):
            return None
        return (sw_d, sar_d, ti_d, u_sw, u_sar)

    picked = []
    seen_ti = set()
    for tid, tag in _CURATED_HOME_CHAINS:
        ti_d = ti_by_id.get(tid)
        if not ti_d or tid in seen_ti:
            continue
        ch = resolve_chain(ti_d)
        if ch:
            seen_ti.add(tid)
            picked.append((*ch, tag))
        if len(picked) >= limit:
            return picked

    # Fallback if fewer than limit curated IDs exist in this build
    extras = []
    for ti_d in ti_comp.get("designs") or []:
        tid = ti_d.get("id")
        if not tid or tid in seen_ti:
            continue
        ch = resolve_chain(ti_d)
        if not ch:
            continue
        sw_d, sar_d, _, _, _ = ch
        t_full = (ti_d.get("results") or {}).get("full") or {}
        s_full = (sar_d.get("results") or {}).get("full") or {}
        robust = 1 if (t_full.get("robust") and s_full.get("robust")) else 0
        clean = 1 if all((x.get("physical") or {}).get("drc") and (x.get("physical") or {}).get("lvs") for x in (sw_d, sar_d, ti_d)) else 0
        m_ch = int((t_full.get("metrics") or {}).get("m_channels") or 0)
        extras.append(((robust, clean, 1 if m_ch == 8 else 0, m_ch), ch))
    extras.sort(key=lambda x: x[0], reverse=True)
    for _, ch in extras:
        if len(picked) >= limit:
            break
        sw_d, sar_d, ti_d, u_sw, u_sar = ch
        nb = (sar_d.get("axes") or {}).get("nbits") or "8"
        cap = ((sar_d.get("axes") or {}).get("cap") or "MIM").upper()
        vdd = f"{ti_d.get('vdd', 1.8):g} V" if _is_num(ti_d.get("vdd")) else ""
        tm = ((ti_d.get("results") or {}).get("full") or {}).get("metrics") or {}
        m_ch = int(tm.get("m_channels") or u_sar.get("count") or 8)
        tag = f"{nb}b {cap} · {vdd} · {m_ch}-Way".strip(" ·")
        picked.append((sw_d, sar_d, ti_d, u_sw, u_sar, tag))
    return picked


def _read_gallery_slice_cached(cfg: dict, comp: dict, cid: str, out: Path, pack_name: str, off: int, length: int,
                               gpack_cache: dict) -> bytes | None:
    """Read [off:off+length] from local gallery pack, or fetch-and-cache pack once over HTTP."""
    candidates = [out / "c" / cid / pack_name]
    for sh in (cfg.get("shards") or {}).values():
        if sh.get("path"):
            candidates.append(HUB_ROOT / sh["path"] / "c" / cid / pack_name)
    for p in candidates:
        if p.is_file():
            try:
                with p.open("rb") as fh:
                    fh.seek(off)
                    blob = fh.read(length)
                if len(blob) == length and blob[:2] == b"\xff\xd8":
                    return blob
            except OSError:
                pass
    ckey = (cid, pack_name)
    if ckey not in gpack_cache:
        raw = None
        base = comp.get("base") or ""
        if base.startswith("/hub-gemini4-assets-1/"):
            base = "https://aicdb.github.io" + base
        if base.startswith(("http://", "https://")):
            url = base.rstrip("/") + "/" + urllib.parse.quote(pack_name)
            try:
                with urllib.request.urlopen(url, timeout=30) as resp:
                    raw = resp.read()
            except Exception:  # noqa: BLE001
                raw = None
        gpack_cache[ckey] = raw
    raw = gpack_cache.get(ckey)
    if raw and off + length <= len(raw):
        blob = raw[off:off + length]
        if blob[:2] == b"\xff\xd8":
            return blob
    return None


def _compress_step_xy(xs: list, ys: list) -> tuple[list[float], list[float]] | None:
    """If (x, y) is a piecewise-constant staircase (<= 96 value transitions), keep exact plateau endpoints."""
    pts = [(float(x), float(y)) for x, y in zip(xs, ys) if _is_num(x) and _is_num(y)]
    n = len(pts)
    if n < 24:
        return None
    changes = 0
    for i in range(1, n):
        if pts[i][1] != pts[i - 1][1]:
            changes += 1
            if changes > 96:
                return None
    if changes < 2:
        return None
    out = [pts[0]]
    for i in range(1, n):
        if pts[i][1] != pts[i - 1][1]:
            if out[-1] != pts[i - 1]:
                out.append(pts[i - 1])
            out.append(pts[i])
    if out[-1] != pts[-1]:
        out.append(pts[-1])
    return [round(p[0], 4) for p in out], [round(p[1], 4) for p in out]


def _extract_transient_plot(doc: dict, step_key: str, design_meta: dict) -> dict | None:
    """Extract one flagship transient simulation waveform from a design's detail doc."""
    charts = _walk_detail_charts(doc.get("blocks") if isinstance(doc, dict) else [])
    if not charts:
        return None

    picked = None
    allow_y2 = False
    if step_key == "switch":
        picked = (
            next((c for c in charts if c.get("stage") == "full" and "turn-on" in (c.get("title") or "").lower()), None)
            or next((c for c in charts if c.get("stage") == "full" and "on/off cycle" in (c.get("title") or "").lower()), None)
            or next((c for c in charts if "turn-on" in (c.get("title") or "").lower()), None)
            or next((c for c in charts if "time" in str(((c.get("layout") or {}).get("xaxis") or {}).get("title") or "").lower()), None)
        )
        name_map = {
            "ck": "Clock (ck)",
            "switch gate": "Bootstrapped gate",
            "output": "Switch output",
        }
        title = "Bootstrapped Turn-On Transient"
        t_on = design_meta.get("t_on_ns")
        t_gate = design_meta.get("t_gate_ps")
        subtitle = (f"Full post-PEX (tt, 27 °C) · t_on = {t_on} · gate delay = {t_gate}"
                    if t_on and t_gate else "Full post-PEX SPICE transient")
    elif step_key == "sar":
        picked = (
            next((c for c in charts if "16-cycle full-sine" in (c.get("title") or "").lower()), None)
            or next((c for c in charts if "reconstructed digital output" in (c.get("title") or "").lower()), None)
            or next((c for c in charts if "cdac top-plate" in (c.get("title") or "").lower()), None)
            or next((c for c in charts if "time" in str(((c.get("layout") or {}).get("xaxis") or {}).get("title") or "").lower()), None)
        )
        allow_y2 = True
        nb = int(design_meta.get("nbits") or 8)
        name_map = {
            "V(VIP) − V(VIN) (sine input)": "Analog input V(VIP)-V(VIN)",
            "V(VIP) - V(VIN) (sine input)": "Analog input V(VIP)-V(VIN)",
            "Digital output code D[0..K]": f"Reconstructed digital D[0..{nb - 1}]",
            "TOP_P (CDAC +)": "TOP_P (CDAC +)",
            "TOP_N (CDAC −)": "TOP_N (CDAC -)",
            "TOP_N (CDAC -)": "TOP_N (CDAC -)",
            "VCM_INT (OPA buffer)": "VCM_INT",
        }
        picked_title = str((picked or {}).get("title") or "")
        if "16-cycle full-sine" in picked_title.lower():
            title = "16-cycle full-sine analog input & reconstructed digital output (17 total clock cycles)"
            subtitle = f"Full-chip post-PEX SPICE · {nb}-bit coherent conversion"
        else:
            title = picked_title or "16-cycle full-sine analog input & reconstructed digital output (17 total clock cycles)"
            subtitle = f"Post-PEX SPICE · {nb}-bit SAR binary search"
    else:
        picked = (
            next((c for c in charts if "fft" in (c.get("title") or "").lower() and "uncalibrated" in (c.get("title") or "").lower()), None)
            or next((c for c in charts if "fft" in (c.get("title") or "").lower() or "spectrum" in (c.get("title") or "").lower()), None)
            or next((c for c in charts if "track-and-hold" in (c.get("title") or "").lower()), None)
        )
        name_map = {
            "Uncalibrated Spectrum (dBc)": "Uncalibrated (dBc)",
            "Calibrated Post-PEX Spectrum (dBc)": "Calibrated post-PEX (dBc)",
            "Vernier Clock phi_s (V)": "Vernier clock (phi_s)",
            "Analog Input vin_p (V)": "Analog input (vin_p)",
            "Sampled Hold Output vsh_p (V)": "Sampled hold (vsh_p)",
        }
        is_fft = bool(picked and ("fft" in (picked.get("title") or "").lower() or "spectrum" in (picked.get("title") or "").lower()))
        title = "Coherent Near-Nyquist FFT Spectrum (Uncalibrated vs. Calibrated)" if is_fft else "Track-and-Hold & Vernier Clock Transient"
        subtitle = design_meta.get("ti_plot_sub") or ("256-point coherent FFT · interleaving spur calibration" if is_fft else "Multi-phase interleaved T/H & vernier sampling")

    if not picked:
        return None

    layout = picked.get("layout") or {}
    x_raw = (layout.get("xaxis") or {}).get("title")
    y_raw = (layout.get("yaxis") or {}).get("title")
    y2_cfg = layout.get("yaxis2") or {}
    y2_raw = y2_cfg.get("title")
    x_label = x_raw.get("text") if isinstance(x_raw, dict) else (str(x_raw) if x_raw else "Time (ns)")
    y_label = y_raw.get("text") if isinstance(y_raw, dict) else (str(y_raw) if y_raw else "Voltage (V)")
    y2_label = y2_raw.get("text") if isinstance(y2_raw, dict) else (str(y2_raw) if y2_raw else "")
    y2_label = y2_label.replace("\u2026", "..")
    if x_label.lower() == "time (ns)":
        x_label = "Time (ns)"
    if y_label.strip() in ("V", "v"):
        y_label = "Voltage (V)"

    is_fft_plot = step_key == "ti" and ("fft" in title.lower() or "spectrum" in title.lower())
    raw_traces = picked.get("data") or []
    if is_fft_plot:
        # Keep strictly ONLY the 2 real FFT spectrum curves (raw/uncalibrated vs. post-calibration).
        # Strip Plotly vertical stem-stick helpers (showlegend=False, None gap breaks, or duplicate-x sticks)
        # and any auxiliary marker/annotation traces that would otherwise render as zig-zag polylines.
        def _is_stem_or_helper(tr: dict) -> bool:
            if tr.get("showlegend") is False:
                return True
            rx = tr.get("x") or []
            if any(v is None for v in rx):
                return True
            nums = [float(v) for v in rx if _is_num(v) and math.isfinite(float(v))]
            if len(nums) >= 4 and sum(1 for a, b in zip(nums, nums[1:]) if a == b) >= len(nums) // 3:
                return True
            return False

        spec_traces = [tr for tr in raw_traces if isinstance(tr, dict) and not _is_stem_or_helper(tr)]
        raw_tr = next((t for t in spec_traces if any(k in str(t.get("name") or "").lower() for k in ("raw", "uncal"))), None)
        cal_tr = next((t for t in spec_traces if t is not raw_tr and "cal" in str(t.get("name") or "").lower()), None)
        chosen = [t for t in (raw_tr, cal_tr) if t is not None]
        if len(chosen) < 2:
            for t in spec_traces:
                if t not in chosen:
                    chosen.append(t)
                if len(chosen) >= 2:
                    break
        traces_iter = chosen[:2]
    else:
        traces_iter = raw_traces[:4]

    series = []
    has_y2 = False
    for tr in traces_iter:
        is_y2 = tr.get("yaxis") == "y2"
        if is_y2 and not allow_y2:
            continue
        raw_x, raw_y = tr.get("x") or [], tr.get("y") or []
        if is_fft_plot:
            by_x: dict[float, float] = {}
            for x, y in zip(raw_x, raw_y):
                if _is_num(x) and _is_num(y):
                    fx, fy = float(x), float(y)
                    if math.isfinite(fx) and math.isfinite(fy):
                        if fx not in by_x or fy > by_x[fx]:
                            by_x[fx] = fy
            pts = sorted(by_x.items(), key=lambda p: p[0])
            if len(pts) <= 512:
                xs = [round(p[0], 4) for p in pts]
                ys = [round(p[1], 4) for p in pts]
            else:
                # Peak-preserving envelope decimation for large FFTs
                buckets = 256
                span = len(pts) / buckets
                out_pts = [pts[0]]
                for b in range(buckets):
                    seg = pts[int(b * span):max(int(b * span) + 1, int((b + 1) * span))]
                    if seg:
                        hi = max(seg, key=lambda p: p[1])
                        lo = min(seg, key=lambda p: p[1])
                        for p_item in (sorted([lo, hi], key=lambda p: p[0]) if hi != lo else [hi]):
                            if out_pts[-1] != p_item:
                                out_pts.append(p_item)
                if out_pts[-1] != pts[-1]:
                    out_pts.append(pts[-1])
                xs = [round(p[0], 4) for p in out_pts]
                ys = [round(p[1], 4) for p in out_pts]
        else:
            step_xy = _compress_step_xy(raw_x, raw_y)
            if step_xy is not None:
                xs, ys = step_xy
            else:
                xs, ys = _downsample_xy(raw_x, raw_y, max_pts=220)
        if len(xs) < 2:
            continue
        raw_name = str(tr.get("name") or f"Trace {len(series) + 1}")
        mapped_name = name_map.get(raw_name, raw_name)
        if is_fft_plot:
            mapped_name = re.sub(r"^Raw Post-PEX\s*\(ENOB=([^)]+)\)$", r"Raw (\1)", mapped_name)
            mapped_name = re.sub(r"^Calibrated(?:\s+Cal-\w+)?\s*\(ENOB=([^)]+)\)$", r"Calibrated (\1)", mapped_name)
        item = {
            "name": _strip_decorative_glyphs(mapped_name),
            "x": xs,
            "y": ys,
        }
        line_shape = (tr.get("line") or {}).get("shape")
        if line_shape in ("hv", "vh", "hvh", "vhv"):
            item["shape"] = line_shape
        if is_y2:
            item["yAxis"] = "y2"
            has_y2 = True
        series.append(item)
    if not series:
        return None
    plot_out = {
        "title": _strip_decorative_glyphs(title),
        "subtitle": _strip_decorative_glyphs(subtitle),
        "xLabel": _strip_decorative_glyphs(x_label),
        "yLabel": _strip_decorative_glyphs(y_label),
        "series": series,
    }
    if is_fft_plot:
        plot_out["yRange"] = [-120.0, 4.0]
        plot_out["yTicks"] = [-120, -90, -60, -30, 0]
    if has_y2:
        plot_out["y2Label"] = _strip_decorative_glyphs(y2_label or "Code")
        y2_rng = y2_cfg.get("range")
        if isinstance(y2_rng, (list, tuple)) and len(y2_rng) == 2 and all(_is_num(v) for v in y2_rng):
            plot_out["y2Range"] = [float(y2_rng[0]), float(y2_rng[1])]
    return plot_out


def _fmt_si_val(val, unit: str, digits: int = 3) -> str:
    if not _is_num(val):
        return "-"
    v = float(val)
    a = abs(v)
    prefixes = ((1e9, "G"), (1e6, "M"), (1e3, "k"), (1.0, ""), (1e-3, "m"), (1e-6, "µ"), (1e-9, "n"), (1e-12, "p"), (1e-15, "f"))
    if a == 0:
        return f"0 {unit}".strip()
    pf, ps = (1e-15, "f")
    for f, s in prefixes:
        if a >= f * 0.9995:
            pf, ps = f, s
            break
    scaled = v / pf
    s_num = f"{scaled:.{digits}g}"
    return f"{s_num} {ps}{unit}".strip()


# Exact pad=12 GDS-verified sub-block normalized rectangles [x, y, w, h, rotDeg] for curated candidate chains
# (TI -> SAR boxes = Slice 0 / channel 0 at slot (0,0), R0, xref=False, extracted from ti-gen 46407b09 GDS;
#  SAR -> Switch boxes = un-mirrored xref=False bootstrapped switch, extracted from sar-gen compact c4a3116 GDS)
_KNOWN_CHILD_BOXES = {
    # Candidate #1: boot_dnw_dum__3p3v__100u-1m -> sar_12b_3v3_mvote_mim -> ti4_direct_3v3_12b_hs
    ("sar_12b_3v3_mvote_mim", "boot_dnw_dum__3p3v__100u-1m"): {
        "x": 0.0346, "y": 0.3345, "w": 0.1850, "h": 0.1501, "rotDeg": -90,
        "count": 2, "label": "Bootstrapped S/H switch (2×)",
    },
    ("ti4_direct_3v3_12b_hs", "sar_12b_3v3_mvote_mim"): {
        "x": 0.0251, "y": 0.5027, "w": 0.3451, "h": 0.4656, "rotDeg": 0,
        "count": 4, "label": "12-bit SAR slice (4× interleaved)",
    },
    # Candidate #2: boot_dnw_dum__1p8v__100u-1m -> sar_12b_1v8_mvote_mim -> mp5_direct_1v8_12b_hs
    ("sar_12b_1v8_mvote_mim", "boot_dnw_dum__1p8v__100u-1m"): {
        "x": 0.0344, "y": 0.2889, "w": 0.1941, "h": 0.1290, "rotDeg": -90,
        "count": 2, "label": "Bootstrapped S/H switch (2×)",
    },
    ("mp5_direct_1v8_12b_hs", "sar_12b_1v8_mvote_mim"): {
        "x": 0.0241, "y": 0.5662, "w": 0.3130, "h": 0.4040, "rotDeg": 0,
        "count": 5, "label": "12-bit SAR slice (5× interleaved)",
    },
    # Candidate #3: boot_dnw_dum__1p8v__10u-100u -> sar_10b_1v8_vcm_mom -> mp7_direct_1v8_10b_hs
    ("sar_10b_1v8_vcm_mom", "boot_dnw_dum__1p8v__10u-100u"): {
        "x": 0.0387, "y": 0.3964, "w": 0.1615, "h": 0.1848, "rotDeg": 0,
        "count": 2, "label": "Bootstrapped S/H switch (2×)",
    },
    ("mp7_direct_1v8_10b_hs", "sar_10b_1v8_vcm_mom"): {
        "x": 0.0303, "y": 0.7172, "w": 0.3073, "h": 0.2580, "rotDeg": 0,
        "count": 7, "label": "10-bit SAR slice (7× interleaved)",
    },
    # Candidate #4: boot_dnw__3p3v__10u-100u -> sar_10b_3v3_vcm_mom -> mp5_direct_3v3_10b_hs
    ("sar_10b_3v3_vcm_mom", "boot_dnw__3p3v__10u-100u"): {
        "x": 0.0379, "y": 0.4340, "w": 0.1774, "h": 0.1849, "rotDeg": 0,
        "count": 2, "label": "Bootstrapped S/H switch (2×)",
    },
    ("mp5_direct_3v3_10b_hs", "sar_10b_3v3_vcm_mom"): {
        "x": 0.0294, "y": 0.6684, "w": 0.3083, "h": 0.3015, "rotDeg": 0,
        "count": 5, "label": "10-bit SAR slice (5× interleaved)",
    },
    # Candidate #5: boot_dnw_dum__1p8v__10u-100u -> sar_8b_1v8_smono_mom -> mp7_direct_1v8_8b_hs
    ("sar_8b_1v8_smono_mom", "boot_dnw_dum__1p8v__10u-100u"): {
        "x": 0.0469, "y": 0.4224, "w": 0.2153, "h": 0.1996, "rotDeg": 0,
        "count": 2, "label": "Bootstrapped S/H switch (2×)",
    },
    ("mp7_direct_1v8_8b_hs", "sar_8b_1v8_smono_mom"): {
        "x": 0.0296, "y": 0.6856, "w": 0.2297, "h": 0.2842, "rotDeg": 0,
        "count": 7, "label": "8-bit SAR slice (7× interleaved)",
    },
    # Candidate #6: boot_dnw_dum__3p3v__10u-100u -> sar_8b_3v3_smono_mom -> ti8_hier_3v3_8b_hs
    ("sar_8b_3v3_smono_mom", "boot_dnw_dum__3p3v__10u-100u"): {
        "x": 0.0456, "y": 0.4266, "w": 0.2445, "h": 0.2080, "rotDeg": 0,
        "count": 2, "label": "Bootstrapped S/H switch (2×)",
    },
    ("ti8_hier_3v3_8b_hs", "sar_8b_3v3_smono_mom"): {
        "x": 0.0286, "y": 0.6932, "w": 0.2307, "h": 0.2766, "rotDeg": 0,
        "count": 8, "label": "8-bit SAR slice (8× interleaved)",
    },
}


def _extract_home_pool(cfg: dict, comp: dict, cid: str, out: Path, story_dir: Path,
                       feat_d: dict, cols: int, rows: int, featured_slot: int,
                       pack_prefix: str, gpack_cache: dict, aspect_max: float = 2.2,
                       exclude_ids: set[str] | None = None) -> dict:
    """Extract cols*rows diverse clean layout thumbnails into a single binary JPEG pack."""
    pool_count = cols * rows
    gal = comp.get("gallery") or {}
    packs = gal.get("packs") or []
    items = gal.get("items") or {}
    by_id = {d["id"]: d for d in comp.get("designs") or [] if d.get("id")}
    skip_ids = set(exclude_ids or ()) | {feat_d["id"]}

    def collect_buckets(max_aspect: float, require_clean: bool) -> dict[tuple[str, str], list[tuple[str, dict, list]]]:
        b: dict[tuple[str, str], list[tuple[str, dict, list]]] = {}
        for did, entry in items.items():
            if did in skip_ids or not isinstance(entry, (list, tuple)) or len(entry) < 5:
                continue
            pidx, off, length, w, h = entry[0], entry[1], entry[2], entry[3], entry[4]
            if pidx < 0 or pidx >= len(packs) or length <= 0 or w <= 0 or h <= 0:
                continue
            if max(w / h, h / w) > max_aspect:
                continue
            d = by_id.get(did) or {"id": did, "title": did}
            if require_clean:
                phys = d.get("physical") or {}
                if not (phys.get("drc") and phys.get("lvs")):
                    continue
            fam = str(d.get("family") or did.split("__")[0].split("_")[0])
            tech = str(d.get("technology") or comp.get("technology") or "")
            b.setdefault((fam, tech), []).append((did, d, list(entry)))
        return b

    buckets = collect_buckets(aspect_max, True)
    if sum(len(v) for v in buckets.values()) < pool_count - 1:
        buckets = collect_buckets(3.0, False)

    for k in buckets:
        buckets[k].sort(key=lambda item: (-min(item[2][2], 64000), item[0]))
    by_tech: dict[str, list[tuple[str, str]]] = {}
    for k in sorted(buckets.keys(), key=lambda x: (x[0], x[1])):
        by_tech.setdefault(k[1], []).append(k)
    tech_cycle = list((cfg.get("technologies") or {}).keys())
    tech_cycle = [t for t in tech_cycle if t in by_tech] + [t for t in sorted(by_tech) if t not in tech_cycle]
    bucket_keys: list[tuple[str, str]] = []
    while any(by_tech.values()):
        for t in tech_cycle:
            if by_tech.get(t):
                bucket_keys.append(by_tech[t].pop(0))

    others: list[tuple[str, dict, list]] = []
    seen_ids = set(skip_ids)
    while len(others) < pool_count - 1 and bucket_keys:
        progressed = False
        for k in list(bucket_keys):
            if len(others) >= pool_count - 1:
                break
            lst = buckets[k]
            while lst and lst[0][0] in seen_ids:
                lst.pop(0)
            if lst:
                item = lst.pop(0)
                seen_ids.add(item[0])
                others.append(item)
                progressed = True
        if not progressed:
            break

    feat_entry = items.get(feat_d["id"])
    pool_specs: list[tuple[str, dict, list, bool]] = []
    oi = 0
    for slot in range(pool_count):
        if slot == featured_slot and feat_entry:
            pool_specs.append((feat_d["id"], feat_d, list(feat_entry), True))
        elif oi < len(others):
            did, d, ent = others[oi]
            pool_specs.append((did, d, ent, False))
            oi += 1

    try:
        if str(HUB_ROOT / "tools") not in sys.path:
            sys.path.insert(0, str(HUB_ROOT / "tools"))
        import gdsthumb  # noqa: E402
    except Exception:  # noqa: BLE001
        gdsthumb = None

    buf = bytearray()
    pool_out = []
    for did, d, ent, is_feat in pool_specs:
        pidx, off, length, w, h = int(ent[0]), int(ent[1]), int(ent[2]), int(ent[3]), int(ent[4])
        blob = _read_gallery_slice_cached(cfg, comp, cid, out, packs[pidx], off, length, gpack_cache)
        if not blob:
            continue
        if gdsthumb is not None and max(w, h) > 200:
            try:
                blob, w, h = gdsthumb.make_gallery_jpeg(blob, max_dim=200, quality=48)
            except Exception:  # noqa: BLE001
                pass
        pack_off = len(buf)
        buf.extend(blob)
        pool_out.append({
            "off": pack_off,
            "len": len(blob),
            "design_id": did,
            "title": _strip_decorative_glyphs(d.get("title") or did),
            "tech": d.get("technology") or comp.get("technology") or "",
            "w": w,
            "h": h,
            "featured": is_feat,
        })

    pack_path = ""
    if buf:
        raw_pack = bytes(buf)
        h8 = hashlib.sha1(raw_pack).hexdigest()[:8]
        fname = f"{pack_prefix}_{h8}.bin"
        (story_dir / fname).write_bytes(raw_pack)
        pack_path = f"data/home_story/{fname}"

    actual_feat_idx = next((i for i, x in enumerate(pool_out) if x["featured"]), 0)
    return {
        "cols": cols,
        "rows": rows,
        "pack": pack_path,
        "packBytes": len(buf),
        "totalDesigns": len(comp.get("designs") or []),
        "featuredIndex": actual_feat_idx,
        "items": pool_out,
    }


_EXPLORED_LABEL_RE = re.compile(r"\b(dse|design[- ]space sweep|sweep configurations|explored design points)\b", re.I)
_EXPLORED_LABEL_SKIP_RE = re.compile(r"feasible|robust|pvt|corner", re.I)
_EXPLORED_NUM_RE = re.compile(r"(?<![\d.])\d{1,3}(?:,\d{3})+(?![\d,])|(?<![\d.,])\d+(?![\d,])")


def _component_explored_points(c_obj: dict) -> int:
    """True explored design-point count of one component: every design-space-explorer (DSE) /
    sweep candidate evaluated, including candidates that never got a layout.

    Derived only from the component JSON `stats` (present in local builds and in
    shard-cache-restored CI builds alike). A stat counts when its label names a DSE / design-space
    sweep; numbers embedded in the label as "(<variant>: N)" are further explored sets (e.g. the
    op-amp 200 fF library) and are added. Several matching stats of one component describe the same
    sweep, so the largest wins (no double counting).
    """
    best = 0
    for s in c_obj.get("stats") or []:
        label = str(s.get("label") or "")
        if not _EXPLORED_LABEL_RE.search(label) or _EXPLORED_LABEL_SKIP_RE.search(label):
            continue
        val = str(s.get("value") or "").strip()
        m = _EXPLORED_NUM_RE.fullmatch(val)
        if not m:
            continue
        n = int(val.replace(",", ""))
        for extra in re.findall(r"\(\s*[^():]+:\s*(\d{1,3}(?:,\d{3})+|\d+)\s*\)", label):
            n += int(extra.replace(",", ""))
        best = max(best, n)
    return best


def _compute_db_stats(out: Path, catalog: dict) -> dict:
    """Compute exact real database status counters across all active catalog components."""
    comps = catalog.get("components") or []
    allowed_techs = set((catalog.get("technologies") or {}).keys())
    seen_techs: set[str] = set()
    total_designs = 0
    total_clean = 0
    total_topologies = 0
    explored_total = 0
    explored_extra: dict[str, list[int]] = {}
    for c_item in comps:
        cid = c_item.get("id")
        rows = c_item.get("rows") or []
        n_designs = len(rows)
        n_explored = 0
        for r in rows:
            t = r[0] if r else None
            if allowed_techs and t and t not in allowed_techs:
                continue
            if t:
                seen_techs.add(t)
            total_designs += 1
            if len(r) > 4 and r[4]:
                total_clean += 1
        cpath = out / "data" / "components" / f"{cid}.json"
        nf = 1
        if cpath.is_file():
            try:
                c_obj = json.loads(cpath.read_text())
                n_designs = max(n_designs, len(c_obj.get("designs") or []))
                n_explored = _component_explored_points(c_obj)
                axes = c_obj.get("axes") or {}
                fams = c_obj.get("families") or []
                topo_ax = axes.get("topology") or axes.get("arch") or axes.get("architecture")
                if topo_ax and isinstance(topo_ax.get("values"), list) and topo_ax["values"]:
                    nf = len(topo_ax["values"])
                elif fams:
                    nf = len(fams)
                else:
                    nf = 1
            except Exception:  # noqa: BLE001
                nf = 1
        total_topologies += nf
        explored_total += max(n_designs, n_explored)
        if n_explored > n_designs:
            explored_extra[cid] = [n_designs, n_explored]
    print("explored design points (max(designs, DSE/sweep) per component): " + ", ".join(
        f"{k}={v[1]:,} (catalog {v[0]:,})" for k, v in sorted(explored_extra.items())) + f" => total {explored_total:,}")
    return {
        "pdks": len(seen_techs) or len(allowed_techs),
        "categories": len(comps),
        "topologies": total_topologies,
        "designPoints": total_designs,
        "exploredDesignPoints": explored_total,
        "validatedLayouts": total_clean,
    }


def extract_home_story(cfg: dict, out: Path, catalog: dict, link: bool = False):
    """Extract curated verified Switch -> SAR -> TI-ADC candidate chains and DB stats for Home (#/)."""
    needed = {}
    for cid in ("switch", "sar", "ti"):
        cpath = out / "data" / "components" / f"{cid}.json"
        if not cpath.is_file():
            print(f"home_story: skipped (missing {cid}.json in build)")
            return
        try:
            needed[cid] = json.loads(cpath.read_text())
        except Exception as e:  # noqa: BLE001
            print(f"home_story: skipped ({cid}.json read error: {e})")
            return

    sw_comp, sar_comp, ti_comp = needed["switch"], needed["sar"], needed["ti"]
    chains = _pick_home_story_candidates(sw_comp, sar_comp, ti_comp, limit=6)
    if not chains:
        print("home_story: skipped (no verified TI -> SAR -> Switch chain found)")
        return

    story_dir = out / "data" / "home_story"
    if story_dir.exists():
        shutil.rmtree(story_dir)
    story_dir.mkdir(parents=True, exist_ok=True)
    pack_cache: dict = {}
    gpack_cache: dict = {}
    tech_names = cfg.get("technologies") or {}

    all_sw_ids = {ch[0]["id"] for ch in chains}
    all_ti_ids = {ch[2]["id"] for ch in chains}
    lead_sw, _, lead_ti, _, _, _ = chains[0]

    # 1. Extract shared 10x8 (80) switch pool & 8x5 (40) TI-ADC pool (featured slot dynamically swaps per candidate)
    sw_pool = _extract_home_pool(
        cfg, sw_comp, "switch", out, story_dir,
        feat_d=lead_sw, cols=10, rows=8, featured_slot=34,
        pack_prefix="pool_switches", gpack_cache=gpack_cache, aspect_max=2.1,
        exclude_ids=all_sw_ids,
    )
    sw_pool["totalSwitchDesigns"] = sw_pool["totalDesigns"]

    ti_pool = _extract_home_pool(
        cfg, ti_comp, "ti", out, story_dir,
        feat_d=lead_ti, cols=8, rows=5, featured_slot=19,
        pack_prefix="pool_ti", gpack_cache=gpack_cache, aspect_max=2.2,
        exclude_ids=all_ti_ids,
    )
    ti_pool["totalTiDesigns"] = ti_pool["totalDesigns"]

    # 2. Helper to extract crisp WebP hero layouts
    def extract_hero_image(cid: str, comp: dict, d: dict, fname_stem: str) -> dict:
        gds = (d.get("files") or {}).get("gds")
        th_meta = (comp.get("thumbs") or {}).get(f"{gds}|") if gds else None
        if th_meta and th_meta.get("src"):
            b64 = _read_pack_member(cfg, comp, cid, out, th_meta["src"], pack_cache)
            if isinstance(b64, str):
                try:
                    raw = base64.b64decode(b64)
                    fname = f"{fname_stem}.webp"
                    (story_dir / fname).write_bytes(raw)
                    w, h = _image_dims_from_bytes(raw)
                    return {
                        "src": f"data/home_story/{fname}",
                        "w": w, "h": h,
                        "width_um": th_meta.get("width_um") or (d.get("physical") or {}).get("width_um"),
                        "height_um": th_meta.get("height_um") or (d.get("physical") or {}).get("height_um"),
                    }
                except Exception:  # noqa: BLE001
                    pass
        gal = comp.get("gallery") or {}
        ent = (gal.get("items") or {}).get(d["id"])
        packs = gal.get("packs") or []
        if ent and len(ent) >= 5 and 0 <= ent[0] < len(packs):
            blob = _read_gallery_slice_cached(cfg, comp, cid, out, packs[ent[0]], int(ent[1]), int(ent[2]), gpack_cache)
            if blob:
                fname = f"{fname_stem}.jpg"
                (story_dir / fname).write_bytes(blob)
                return {
                    "src": f"data/home_story/{fname}",
                    "w": int(ent[3]), "h": int(ent[4]),
                    "width_um": (d.get("physical") or {}).get("width_um"),
                    "height_um": (d.get("physical") or {}).get("height_um"),
                }
        return {"src": "", "w": 720, "h": 720}

    def best_metrics(d: dict) -> dict:
        res = d.get("results") or {}
        for st in ("full", "partial", "pre"):
            if res.get(st) and res[st].get("metrics"):
                return res[st]["metrics"]
        return {}

    def dim_str(phys: dict, img: dict) -> str:
        w = phys.get("width_um") or img.get("width_um")
        h = phys.get("height_um") or img.get("height_um")
        if _is_num(w) and _is_num(h):
            return f"{float(w):.1f} × {float(h):.1f} µm"
        return ""

    def tech_short_name(tid: str) -> str:
        lbl = tech_names.get(tid) or tid or ""
        return re.sub(r"\s*\([^)]*\)\s*", "", lbl).strip()

    sar_arch_names = {
        "lu_domino_2g": "Loop-Unrolled Domino SAR ADC Slice",
        "mvote_red": "Majority-Vote Redundant SAR ADC Slice",
        "vcm_opa_red": "VCM-Buffered SAR ADC Slice",
        "smono_red": "Split-Monotonic Redundant SAR ADC Slice",
        "smono_ulp1m": "Ultra-Low-Power Split-Monotonic SAR ADC Slice",
        "smono": "Split-Monotonic SAR ADC Slice",
    }
    ti_arch_names = {
        "ti2_direct": "Dual-Channel Time-Interleaved ADC",
        "mp3_direct": "3-Phase Ring Time-Interleaved ADC",
        "ti4_direct": "Quadrature Time-Interleaved ADC",
        "mp5_direct": "Multi-Phase Ring Time-Interleaved ADC",
        "mp7_direct": "Multi-Phase Ring Time-Interleaved ADC",
        "ti8_hier": "Hierarchical Time-Interleaved ADC",
        "mp9_hier": "Multi-Phase Hierarchical TI-ADC",
        "ti16_hier": "Dual-Rank Time-Interleaved ADC",
    }

    candidates_out = []
    for c_idx, (sw_d, sar_d, ti_d, u_sw, u_sar, tag) in enumerate(chains, 1):
        sw_m = best_metrics(sw_d)
        sar_m = best_metrics(sar_d)
        ti_m = best_metrics(ti_d)
        sw_phys = sw_d.get("physical") or {}
        sar_phys = sar_d.get("physical") or {}
        ti_phys = ti_d.get("physical") or {}

        sar_doc = _read_pack_member(cfg, sar_comp, "sar", out, sar_d.get("detail"), pack_cache)
        ti_doc = _read_pack_member(cfg, ti_comp, "ti", out, ti_d.get("detail"), pack_cache)

        sw_img = extract_hero_image("switch", sw_comp, sw_d, f"cand_{c_idx}_switch")
        sar_img = extract_hero_image("sar", sar_comp, sar_d, f"cand_{c_idx}_sar")
        ti_img = extract_hero_image("ti", ti_comp, ti_d, f"cand_{c_idx}_ti")

        sw_tech = sw_d.get("technology") or sw_comp.get("technology") or "gf180mcuD"
        sar_tech = sar_d.get("technology") or sar_comp.get("technology") or sw_tech
        ti_tech = ti_d.get("technology") or ti_comp.get("technology") or sar_tech

        has_dummy = "dum" in sw_d["id"]
        sw_vdd_str = f"{sw_d.get('vdd', 1.8):g} V" if _is_num(sw_d.get("vdd")) else "1.8 V"
        sw_desc = (
            "From our pool of generated analog switches, this bulk-bootstrapped deep-N-well cell with "
            "dummy charge-injection cancellation holds constant gate overdrive across the input swing, "
            "delivering flat on-resistance and nanosecond turn-on for precision sampling."
            if has_dummy else
            "From our pool of generated analog switches, this high-density bulk-bootstrapped deep-N-well "
            "pass switch tracks the input on both gate and isolated P-well (V_SB = 0 V), delivering low "
            "on-resistance and high-linearity gigasample front-end tracking."
        )
        sw_schem = {
            "topology": "boot_dnw_dum" if has_dummy else "boot_dnw",
            "hasDummy": has_dummy,
            "title": "Bulk-Bootstrapped DNW + Q-Cancel Schematic" if has_dummy else "Bulk-Bootstrapped DNW Switch Schematic",
            "subtitle": (
                "200 fF MIM bootstrap pump · isolated DNWELL (V_SB = 0 V) · dummy Q-cancel"
                if has_dummy else
                "200 fF MIM bootstrap pump · isolated DNWELL body tie (V_SB = 0 V)"
            ),
            "vdd": sw_vdd_str,
            "cb": "200 fF",
        }

        sar_axes = sar_d.get("axes") or {}
        sar_nbits = int(sar_axes.get("nbits") or 10)
        sar_cap = str(sar_axes.get("cap") or "mim").upper()
        sar_topo = str(sar_axes.get("topology") or "")
        sar_title = f"{sar_nbits}-Bit {sar_arch_names.get(sar_topo, 'SAR ADC Slice')}"
        if sar_topo == "lu_domino_2g":
            sar_desc = (
                f"Two verified instances of that exact bootstrapped switch drive the differential VIP/VIN "
                f"front-end of this {sar_nbits}-bit loop-unrolled domino SAR slice, pairing a matched {sar_cap} "
                f"CDAC array with an unrolled comparator bank for multi-GS/s interleaved operation."
            )
        elif sar_topo == "mvote_red":
            sar_desc = (
                f"Two verified instances of that exact bootstrapped switch form the differential VIP/VIN "
                f"front-end of this {sar_nbits}-bit precision SAR slice, combining a dense {sar_cap} CDAC "
                f"array with 3× majority-voting LSB noise reduction and redundant bit-cycling logic."
            )
        elif sar_topo == "vcm_opa_red":
            sar_desc = (
                f"Two verified instances of that exact bootstrapped switch form the differential VIP/VIN "
                f"front-end of this {sar_nbits}-bit VCM-buffered SAR slice, sampling onto a matched {sar_cap} "
                f"CDAC array backed by an on-slice common-mode op-amp and redundant SAR control logic."
            )
        else:
            sar_desc = (
                f"Two verified instances of that exact bootstrapped switch form the differential VIP/VIN "
                f"front-end of this {sar_nbits}-bit SAR slice, sampling directly onto a matched {sar_cap} "
                f"capacitor DAC paired with a dynamic comparator and asynchronous bit-cycling logic."
            )

        sar_plot = _extract_transient_plot(sar_doc, "sar", {"nbits": sar_nbits})

        ti_axes = ti_d.get("axes") or {}
        ti_fs_str = _fmt_si_val(ti_m.get("fs_hz"), "S/s", 3)
        ti_skew_str = _fmt_si_val(ti_m.get("skew_rms_cal_fs"), "s", 3)
        ti_m_ch = int(ti_m.get("m_channels") or u_sar.get("count") or 8)
        ti_arch = str(ti_axes.get("arch") or "")
        ti_samp = str(ti_axes.get("sampling_mode") or "hierarchical")
        ti_title = f"{ti_m_ch}-Way {ti_arch_names.get(ti_arch, 'Time-Interleaved ADC')}"
        ti_desc = (
            f"{ti_m_ch} matched instances of that {sar_nbits}-bit SAR slice tile this full-chip "
            f"time-interleaved ADC, synchronized by an on-chip ADPLL, vernier delay skew calibration, "
            f"and synthesized digital mux to scale aggregate throughput {ti_m_ch}× to {ti_fs_str}."
        )
        ti_sfdr_str = f"{float(ti_m['sfdr_cal_dbc']):.1f} dBc" if _is_num(ti_m.get("sfdr_cal_dbc")) else "-"
        ti_enob_sub = (
            f"ENOB {float(ti_m['enob_raw']):.2f} -> {float(ti_m['enob_cal']):.2f} b"
            if _is_num(ti_m.get("enob_raw")) and _is_num(ti_m.get("enob_cal"))
            else f"Cal. ENOB {float(ti_m['enob_cal']):.2f} b" if _is_num(ti_m.get("enob_cal")) else ""
        )
        ti_plot = _extract_transient_plot(ti_doc, "ti", {
            "ti_plot_sub": " · ".join(p for p in (
                f"{ti_m_ch}-way {ti_samp}",
                f"f_s = {ti_fs_str}",
                ti_enob_sub,
                f"Cal. SFDR {ti_sfdr_str}",
            ) if p),
        })

        steps = [
            {
                "key": "switch",
                "tier": "TIER 1",
                "tierLabel": "Building Block",
                "component": "switch",
                "design_id": sw_d["id"],
                "href": f"#/switch/{urllib.parse.quote(sw_d['id'], safe='')}",
                "ctaLabel": "Open Switch Design",
                "title": "Bootstrapped Sampling Switch",
                "subtitle": _strip_decorative_glyphs(sw_d.get("title") or sw_d["id"]),
                "tech": tech_short_name(sw_tech),
                "vdd": sw_vdd_str,
                "dimensions": dim_str(sw_phys, sw_img),
                "area": f"{float(sw_phys.get('area_um2') or sw_m.get('area') or 0):,.0f} µm²",
                "description": sw_desc,
                "specs": [
                    {"k": "R_on (typ)", "v": _fmt_si_val(sw_m.get("ron_vtest"), "Ω", 3)},
                    {"k": "Turn-on", "v": _fmt_si_val(sw_m.get("t_on"), "s", 3)},
                    {"k": "Charge inj.", "v": _fmt_si_val(abs(sw_m["q_vtest"]) if _is_num(sw_m.get("q_vtest")) else None, "C", 3)},
                    {"k": "THD (1 MHz)", "v": f"{float(sw_m['thd']):.1f} dB" if _is_num(sw_m.get("thd")) else "-"},
                ],
                "image": sw_img,
                "schematic": sw_schem,
                "plot": None,
                "childBox": None,
            },
            {
                "key": "sar",
                "tier": "TIER 2",
                "tierLabel": "Converter Slice",
                "component": "sar",
                "design_id": sar_d["id"],
                "href": f"#/sar/{urllib.parse.quote(sar_d['id'], safe='')}",
                "ctaLabel": "Open SAR Slice Design",
                "title": sar_title,
                "subtitle": _strip_decorative_glyphs(sar_d.get("title") or sar_d["id"]),
                "tech": tech_short_name(sar_tech),
                "vdd": f"{sar_d.get('vdd', 1.8):g} V" if _is_num(sar_d.get("vdd")) else "",
                "dimensions": dim_str(sar_phys, sar_img),
                "area": f"{float(sar_phys.get('area_um2') or sar_m.get('area') or 0) / 1e6:.3f} mm²",
                "description": sar_desc,
                "specs": [
                    {"k": "Post-PEX ENOB", "v": f"{float(sar_m['enob']):.2f} bit" if _is_num(sar_m.get("enob")) else "-"},
                    {"k": "SNDR", "v": f"{float(sar_m['sndr']):.1f} dB" if _is_num(sar_m.get("sndr")) else "-"},
                    {"k": "SFDR", "v": f"{float(sar_m['sfdr']):.1f} dB" if _is_num(sar_m.get("sfdr")) else "-"},
                    {"k": "Power", "v": _fmt_si_val(sar_m.get("power"), "W", 3)},
                ],
                "image": sar_img,
                "plot": sar_plot,
                "childBox": _KNOWN_CHILD_BOXES.get((sar_d["id"], sw_d["id"])),
            },
            {
                "key": "ti",
                "tier": "TIER 3",
                "tierLabel": "Full-Chip System",
                "component": "ti",
                "design_id": ti_d["id"],
                "href": f"#/ti/{urllib.parse.quote(ti_d['id'], safe='')}",
                "ctaLabel": "Open TI-ADC Design",
                "title": ti_title,
                "subtitle": _strip_decorative_glyphs(ti_d.get("title") or ti_d["id"]),
                "tech": tech_short_name(ti_tech),
                "vdd": f"{ti_d.get('vdd', 1.8):g} V" if _is_num(ti_d.get("vdd")) else "",
                "dimensions": dim_str(ti_phys, ti_img),
                "area": f"{float(ti_phys.get('area_um2') or ti_m.get('area_um2') or 0) / 1e6:.3f} mm²",
                "description": ti_desc,
                "specs": [
                    {"k": "Sample rate", "v": ti_fs_str},
                    {"k": "Cal. ENOB", "v": f"{float(ti_m['enob_cal']):.2f} bit" if _is_num(ti_m.get("enob_cal")) else "-"},
                    {"k": "SFDR", "v": f"{float(ti_m['sfdr_cal_dbc']):.1f} dBc" if _is_num(ti_m.get("sfdr_cal_dbc")) else "-"},
                    {"k": "Residual skew", "v": ti_skew_str},
                ],
                "image": ti_img,
                "plot": ti_plot,
                "childBox": _KNOWN_CHILD_BOXES.get((ti_d["id"], sar_d["id"])),
                "mChannels": ti_m_ch,
            },
        ]

        candidates_out.append({
            "index": c_idx,
            "label": f"#{c_idx}",
            "tag": _strip_decorative_glyphs(tag),
            "chain": {"switch": sw_d["id"], "sar": sar_d["id"], "ti": ti_d["id"]},
            "steps": steps,
        })

    db_stats = _compute_db_stats(out, catalog)
    lead = candidates_out[0]
    story = {
        "schema": "aicdb-home-story/3",
        "defaultCandidate": 0,
        "chain": lead["chain"],
        "steps": lead["steps"],
        "candidates": candidates_out,
        "pool": sw_pool,
        "tiPool": ti_pool,
        "dbStats": db_stats,
    }
    (out / "data" / "home_story.json").write_text(json.dumps(story, separators=(",", ":"), ensure_ascii=False))
    print(
        f"home_story: {len(candidates_out)} candidates (default #{lead['index']}: "
        f"{lead['chain']['switch']} -> {lead['chain']['sar']} -> {lead['chain']['ti']}), "
        f"pools {len(sw_pool['items'])} sw [{sw_pool['packBytes'] // 1024} KB] / "
        f"{len(ti_pool['items'])} ti [{ti_pool['packBytes'] // 1024} KB], "
        f"dbStats={db_stats}"
    )



def _read_locks(lock_file: Path) -> dict[str, str]:
    if not lock_file.is_file():
        return {}
    out = {}
    for line in lock_file.read_text().splitlines():
        parts = line.split()
        if len(parts) >= 4 and parts[3] != "missing":
            out[parts[0]] = parts[3]
    return out


def _shard_cache_file(cfg: dict, src: dict, skey: str | None) -> Path | None:
    if not skey:
        return None
    shard_id = src.get("shard")
    shard_cfg = (cfg.get("shards") or {}).get(shard_id) if shard_id else None
    if shard_cfg and shard_cfg.get("path"):
        cdir = (HUB_ROOT / shard_cfg["path"]).parent / "cache"
        exact = cdir / f"{skey}.json.gz"
        if exact.is_file():
            return exact
        prefix = "-".join(skey.split("-")[:-1]) + "-"
        matches = sorted(cdir.glob(f"{prefix}*.json.gz")) if cdir.is_dir() else []
        if matches:
            return matches[-1]
        return exact
    return None


def _gallery_ready(comp: dict, dst: Path) -> bool:
    gal = comp.get("gallery")
    if not isinstance(gal, dict) or gal.get("v") != GALLERY_VERSION:
        return False
    for gp in gal.get("packs") or []:
        if not (dst / gp).is_file():
            return False
    return True


def _is_shard_cached(cfg: dict, src: dict, skey: str | None, out: Path, require_gallery: bool = False) -> bool:
    scf = _shard_cache_file(cfg, src, skey)
    if not scf or not scf.is_file():
        return False
    try:
        data = json.loads(gzip.decompress(scf.read_bytes()))
        for e in data["entries"]:
            if not e.get("catalog_item", {}).get("commit_date"):
                return False
            sub_cid = e["cid"]
            comp = json.loads(data["components"][sub_cid])
            dst = _comp_dst(cfg, src, sub_cid, out, False)
            if any((d.get("files") or {}).get("gds") for d in comp.get("designs") or []) and not comp.get("thumbs"):
                return False
            for pk in comp.get("packs") or []:
                pid = pk["id"] if isinstance(pk, dict) else pk
                if not (dst / f"_pack_{pid}.bin").is_file():
                    return False
            if require_gallery and not _gallery_ready(comp, dst):
                return False
        return True
    except Exception:  # noqa: BLE001
        return False


def _bust_web_assets(site_dir: Path):
    """Append ?v=<sha1[:8]> to style.css, blocks.js, and app.js in built index.html for cache-busting."""
    idx = site_dir / "index.html"
    if not idx.is_file():
        return
    html = idx.read_text()
    for rel in ("assets/style.css", "assets/blocks.js", "assets/app.js"):
        fp = site_dir / rel
        if fp.is_file():
            h = hashlib.sha1(fp.read_bytes()).hexdigest()[:8]
            html = re.sub(rf'((?:href|src)="){re.escape(rel)}(?:\?v=[0-9a-f]+)?(")', rf"\g<1>{rel}?v={h}\2", html)
    idx.write_text(html)


def build(cfg: dict, sources: list[tuple[dict, Path]], out: Path, link: bool, strict: bool,
          cache_dir: Path, jobs: int) -> int:
    if out.exists():
        shutil.rmtree(out)
    (out / "data" / "components").mkdir(parents=True)
    (out / "c").mkdir()
    shutil.copytree(HUB_ROOT / "web", out, dirs_exist_ok=True)
    _bust_web_assets(out)
    (out / ".nojekyll").write_text("")
    catalog = {"schema": SCHEMA, "site": cfg.get("site", {}), "technologies": cfg.get("technologies", {}),
               "thin_gate_vdd": cfg.get("thin_gate_vdd", {}),
               "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "components": []}
    build_info = {"generated": catalog["generated"], "hub_commit": git_head(HUB_ROOT),
                  "fingerprint": os.environ.get("HUB_FINGERPRINT"), "sources": {}}
    gha = os.environ.get("GITHUB_ACTIONS") == "true"
    locked = _read_locks(HUB_ROOT / "sources.lock")
    scache_root = cache_dir.parent / "sources"
    active_skeys: set[str] = set()
    failures, total = 0, 0

    for src, docs in sources:
        cid = src["id"]
        commit = src.get("commit") or (git_head(docs) if docs.is_dir() else None) or locked.get(cid)
        commit_date = src.get("commit_date") or (git_date(docs, commit or "HEAD") if docs.is_dir() else None)
        skey_head = source_cache_key(cfg, src, commit, None) if not link else None
        skey = source_cache_key(cfg, src, commit, docs if docs.is_dir() else None) if not link else None
        use_skey = skey or (skey_head if _is_shard_cached(cfg, src, skey_head, out) else None)
        scache = (scache_root / skey) if skey else None

        if not link and _is_shard_cached(cfg, src, use_skey, out):
            scf = _shard_cache_file(cfg, src, use_skey)
            data = json.loads(gzip.decompress(scf.read_bytes()))
            shard_base = _shard_base(cfg, src, link)
            tech_order = list((cfg.get("technologies") or {}).keys())
            allowed_techs = set(tech_order) or None
            upgraded = False
            for e in data["entries"]:
                sub_cid = e["cid"]
                c_txt = data["components"][sub_cid]
                c_obj = json.loads(c_txt)
                dst = _comp_dst(cfg, src, sub_cid, out, False)
                changed = False
                want_base = f"{shard_base}c/{sub_cid}/"
                if c_obj.get("base") != want_base:
                    c_obj["base"] = want_base
                    changed = True
                if commit and not c_obj.get("commit"):
                    c_obj["commit"] = commit
                    changed = True
                if _apply_generator_source(src, sub_cid, c_obj, e["catalog_item"]):
                    changed = True
                if _sanitize_component_glyphs(c_obj, e["catalog_item"]):
                    changed = True
                if not _gallery_ready(c_obj, dst):
                    raw_imgs = extract_raw_images_from_dst(c_obj, dst)
                    rep_g = Report(sub_cid)
                    gal, gsize = build_gallery_packs(c_obj, dst, raw_imgs, tech_order, jobs, rep=rep_g,
                                                     allowed_techs=allowed_techs)
                    rep_g.print()
                    c_obj["gallery"] = gal
                    new_size = sum(p.stat().st_size for p in dst.rglob("*") if p.is_file())
                    mb = new_size / 1e6
                    c_obj["size_mb"] = round(mb, 1)
                    e["size"] = new_size
                    e["catalog_item"]["size_mb"] = c_obj["size_mb"]
                    e["build_info"]["size_mb"] = c_obj["size_mb"]
                    e["build_info"]["gallery_items"] = len(gal["items"])
                    e["build_info"]["gallery_mb"] = round(gsize / 1e6, 2)
                    nt_i = e["build_info"].get("thumbnails", 0)
                    nf_i = sum(1 for p in dst.rglob("*") if p.is_file())
                    e["build_info"]["hosted_files"] = nf_i
                    e["log"] = (f"[OK] {sub_cid}: {len(c_obj['designs'])} designs, {len(c_obj.get('pages') or [])} pages, "
                                f"{nf_i} hosted files + {nt_i} thumbnails + {len(gal['items'])} gallery ({gsize / 1e6:.1f} MB), {mb:.1f} MB, origin={c_obj.get('origin', 'cached')}")
                    if mb > cfg.get("component_budget_mb", 1e9):
                        print(f"  [warn] {sub_cid}: hosted size {mb:.0f} MB exceeds the per-component budget of {cfg.get('component_budget_mb')} MB")
                        if gha:
                            print(f"::warning title=hub component '{sub_cid}' over size budget::{mb:.0f} MB")
                    changed = True
                    upgraded = True
                if changed:
                    c_txt = json.dumps(c_obj, separators=(",", ":"), ensure_ascii=False)
                    data["components"][sub_cid] = c_txt
                (out / "data" / "components" / f"{sub_cid}.json").write_text(c_txt)
                catalog["components"].append(e["catalog_item"])
                build_info["sources"][sub_cid] = e["build_info"]
                total += e["size"]
                print(f"{e['log']} [{'gallery-upgraded' if upgraded else 'cached'}]")
            if upgraded:
                exact_scf = scf.parent / f"{use_skey}.json.gz"
                exact_scf.parent.mkdir(parents=True, exist_ok=True)
                tmp_scf = exact_scf.with_name(f".{exact_scf.name}.{os.getpid()}.tmp")
                tmp_scf.write_bytes(gzip.compress(json.dumps(data, ensure_ascii=False).encode("utf-8"),
                                                  compresslevel=6, mtime=0))
                os.replace(tmp_scf, exact_scf)
                if scf != exact_scf and scf.is_file():
                    scf.unlink()
                active_skeys.add(use_skey)
            else:
                active_skeys.add(use_skey)
                active_skeys.add(scf.name[:-8])
            continue

        if scache and (scache / "meta.json").is_file():
            try:
                meta = json.loads((scache / "meta.json").read_text())
                if not commit_date and not all(e.get("catalog_item", {}).get("commit_date") for e in meta["entries"]):
                    raise ValueError("missing commit_date in cache")
                shard_base = _shard_base(cfg, src, link)
                comps_map = {}
                for e in meta["entries"]:
                    sub_cid = e["cid"]
                    if commit_date and not e.get("catalog_item", {}).get("commit_date"):
                        e["catalog_item"]["commit_date"] = commit_date
                        e["build_info"]["commit_date"] = commit_date
                    c_path = scache / "components" / f"{sub_cid}.json"
                    c_txt = c_path.read_text()
                    c_obj = json.loads(c_txt)
                    changed = False
                    want_base = f"{shard_base}c/{sub_cid}/"
                    if c_obj.get("base") != want_base:
                        c_obj["base"] = want_base
                        changed = True
                    if commit and not c_obj.get("commit"):
                        c_obj["commit"] = commit
                        changed = True
                    if commit_date and not c_obj.get("commit_date"):
                        c_obj["commit_date"] = commit_date
                        changed = True
                    if _apply_generator_source(src, sub_cid, c_obj, e["catalog_item"]):
                        changed = True
                    if _sanitize_component_glyphs(c_obj, e["catalog_item"]):
                        changed = True
                    if changed:
                        c_txt = json.dumps(c_obj, separators=(",", ":"), ensure_ascii=False)
                        c_path.write_text(c_txt)
                    comps_map[sub_cid] = c_txt
                    (out / "data" / "components" / f"{sub_cid}.json").write_text(c_txt)
                    _sync_dir(scache / "c" / sub_cid, _comp_dst(cfg, src, sub_cid, out, link))
                    catalog["components"].append(e["catalog_item"])
                    build_info["sources"][sub_cid] = e["build_info"]
                    total += e["size"]
                    print(f"{e['log']} [cached]")
                scf = _shard_cache_file(cfg, src, skey)
                if scf is not None and not scf.is_file():
                    scf.parent.mkdir(parents=True, exist_ok=True)
                    scf.write_bytes(gzip.compress(json.dumps({"entries": meta["entries"], "components": comps_map},
                                                             ensure_ascii=False).encode("utf-8"), compresslevel=6, mtime=0))
                active_skeys.add(skey)
                continue
            except Exception as e:  # noqa: BLE001
                print(f"  [warn] cache restore failed for {cid} ({e}), rebuilding")

        rep = Report(cid)
        if not docs.is_dir():
            rep.err(f"source directory not found: {docs}")
            rep.print(); failures += 1
            continue
        ex = load_export(cid, docs, rep, src.get("exporter", "hub/export.py"))
        if ex is None:
            rep.print(); failures += 1
            print(f"[ERR] {cid}: skipped")
            if gha:
                print(f"::error title=hub component '{cid}' not published::" + " | ".join(rep.errors[:5]).replace("\n", " "))
            continue
        try:
            subs = expand_manifest(ex, cid, rep)
            if rep.errors:
                rep.print(); failures += 1
                print(f"[ERR] {cid}: manifest invalid")
                continue
            entries = []
            src_ok = True
            for sub, group in subs:
                ok, size, entry = build_one(cfg, src, sub, group, commit, out, link, cache_dir, jobs, catalog, build_info, gha,
                                            commit_date=commit_date)
                total += size
                if ok and entry:
                    entries.append(entry)
                else:
                    src_ok = False
                    failures += 1
            if src_ok and scache is not None and entries:
                tmp_scache = scache_root / f".{skey}.{os.getpid()}.tmp"
                if tmp_scache.exists():
                    shutil.rmtree(tmp_scache)
                (tmp_scache / "components").mkdir(parents=True, exist_ok=True)
                comps_map = {}
                for e in entries:
                    sub_cid = e["cid"]
                    c_src = out / "data" / "components" / f"{sub_cid}.json"
                    comps_map[sub_cid] = c_src.read_text()
                    shutil.copy2(c_src, tmp_scache / "components" / f"{sub_cid}.json")
                    _sync_dir(_comp_dst(cfg, src, sub_cid, out, link), tmp_scache / "c" / sub_cid)
                (tmp_scache / "meta.json").write_text(json.dumps({"entries": entries}, ensure_ascii=False))
                if scache.exists():
                    shutil.rmtree(scache)
                os.replace(tmp_scache, scache)
                scf = _shard_cache_file(cfg, src, skey)
                if scf is not None:
                    scf.parent.mkdir(parents=True, exist_ok=True)
                    scf.write_bytes(gzip.compress(json.dumps({"entries": entries, "components": comps_map},
                                                             ensure_ascii=False).encode("utf-8"), compresslevel=6, mtime=0))
                active_skeys.add(skey)
        finally:
            ex.close()

    if not link and len(sources) == len(cfg.get("components", [])):
        if scache_root.is_dir():
            for p in scache_root.iterdir():
                if p.is_dir() and p.name not in active_skeys:
                    shutil.rmtree(p, ignore_errors=True)
        for sh in (cfg.get("shards") or {}).values():
            if sh.get("path"):
                cdir = (HUB_ROOT / sh["path"]).parent / "cache"
                if cdir.is_dir():
                    for p in cdir.glob("*.json.gz"):
                        if p.name[:-8] not in active_skeys:
                            p.unlink()

    link_hierarchy(out, catalog)
    link_foundations(cfg, catalog)
    extract_summary_thumbs(cfg, out, catalog, link=link, jobs=jobs)
    extract_home_story(cfg, out, catalog, link=link)
    sys.path.insert(0, str(HUB_ROOT / "tools"))
    import hierarchy_opt  # noqa: E402
    hier = hierarchy_opt.precompute_hierarchy(catalog, verbose=True, jobs=jobs)
    (out / "data" / "hierarchy.json").write_text(json.dumps(hier, separators=(",", ":"), ensure_ascii=False))
    build_info["hierarchy"] = {
        "schema": hier.get("schema"),
        "views": len(hier.get("views", {})),
        "elapsed_s": hier.get("elapsed_s"),
    }
    (out / "data" / "catalog.json").write_text(json.dumps(catalog, separators=(",", ":"), ensure_ascii=False))
    (out / "data" / "build.json").write_text(json.dumps(build_info, indent=1))
    budget = cfg.get("budget_mb", 1000)
    print(f"\nsite: {len(catalog['components'])} components, {total / 1e6:.0f} MB hosted (budget {budget} MB)")
    if total / 1e6 > budget:
        print(f"[ERR] total exceeds the {budget} MB budget")
        return 2
    if not catalog["components"]:
        print("[ERR] no component could be built — refusing to produce an empty site")
        return 3
    if failures and strict:
        return 1
    return 0


def serve(directory: Path, port: int, host: str = "127.0.0.1", root: Path | None = None):
    cfg = json.loads((HUB_ROOT / "sources.json").read_text()) if (HUB_ROOT / "sources.json").is_file() else {}
    shards = {}
    for s in (cfg.get("shards") or {}).values():
        if s.get("base") and s.get("path"):
            bpath = urllib.parse.urlparse(s["base"]).path or s["base"]
            if not bpath.startswith("/"):
                bpath = "/" + bpath
            shards[bpath] = (HUB_ROOT / s["path"]).resolve()
    repo_root = (root or HUB_ROOT.parent).resolve()
    site_dir = directory.resolve()
    if (site_dir / "data" / "catalog.json").is_file():
        shutil.copytree(HUB_ROOT / "web", site_dir, dirs_exist_ok=True)
        _bust_web_assets(site_dir)

    class ShardHandler(http.server.SimpleHTTPRequestHandler):
        def translate_path(self, path: str) -> str:
            clean = path.split("?", 1)[0].split("#", 1)[0]
            for base, sroot in shards.items():
                if clean.startswith(base):
                    rel = urllib.parse.unquote(clean[len(base):].lstrip("/"))
                    return str((sroot / rel).resolve())
            if clean.startswith("/local-raw/"):
                rel = urllib.parse.unquote(clean[len("/local-raw/"):].lstrip("/"))
                return str((repo_root / rel).resolve())
            if clean == "/hub-gemini4" or clean.startswith("/hub-gemini4/"):
                rel = urllib.parse.unquote(clean[len("/hub-gemini4"):].lstrip("/"))
                return str((site_dir / rel).resolve())
            return super().translate_path(path)

    class ReusableTCPServer(http.server.ThreadingHTTPServer):
        allow_reuse_address = True

    handler = functools.partial(ShardHandler, directory=str(site_dir))
    with ReusableTCPServer((host, port), handler) as httpd:
        disp_host = "127.0.0.1" if host == "0.0.0.0" else host
        print(f"\nserving {site_dir} at http://{disp_host}:{port}/  (bound to {host}:{port}, Ctrl-C to stop)")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


# ----------------------------------------------------------------------------- CLI
def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    v = sub.add_parser("validate", help="validate a component export")
    v.add_argument("docs", type=Path)
    v.add_argument("--id")
    p = sub.add_parser("preview", help="build a one-component hub and serve it")
    p.add_argument("docs", type=Path)
    p.add_argument("--id")
    p.add_argument("--port", type=int, default=8000)
    p.add_argument("--out", type=Path)
    p.add_argument("--no-serve", action="store_true")
    b = sub.add_parser("build", help="assemble the full site")
    b.add_argument("--config", type=Path, default=HUB_ROOT / "sources.json")
    b.add_argument("--root", type=Path, default=HUB_ROOT.parent, help="dir with one checkout per source repo, named like the repo")
    b.add_argument("--out", type=Path, default=HUB_ROOT / "_site")
    b.add_argument("--only", help="comma-separated component ids")
    b.add_argument("--link", action="store_true", help="symlink hosted files of native exports (local preview)")
    b.add_argument("--strict", action="store_true")
    b.add_argument("--serve", type=int, metavar="PORT")
    b.add_argument("--host", default="127.0.0.1")
    sv = sub.add_parser("serve", help="build (if needed) and serve the full hub locally")
    sv.add_argument("--config", type=Path, default=HUB_ROOT / "sources.json")
    sv.add_argument("--root", type=Path, default=HUB_ROOT.parent, help="dir with one checkout per source repo")
    sv.add_argument("--out", type=Path, default=HUB_ROOT / "_site")
    sv.add_argument("--port", type=int, default=8000)
    sv.add_argument("--host", default="127.0.0.1")
    sv.add_argument("--rebuild", action="store_true", help="force rebuild of _site before serving")
    c = sub.add_parser("is-cached", help="check if a source commit is in the local build cache")
    c.add_argument("--id", required=True)
    c.add_argument("--commit", required=True)
    c.add_argument("--config", type=Path, default=HUB_ROOT / "sources.json")
    for x in (p, b, sv, c):
        x.add_argument("--thumb-cache", type=Path, default=DEFAULT_THUMB_CACHE)
        x.add_argument("--jobs", type=int, default=os.cpu_count() or 2)
    a = ap.parse_args(argv)
    cfg = json.loads((a.config if a.cmd in ("build", "serve", "is-cached") else HUB_ROOT / "sources.json").read_text())

    if a.cmd == "serve":
        cat_file = a.out / "data" / "catalog.json"
        hier_file = a.out / "data" / "hierarchy.json"
        cfg_file = a.config.resolve()
        need_build = a.rebuild or not cat_file.is_file() or not hier_file.is_file() or (cfg_file.is_file() and cfg_file.stat().st_mtime > cat_file.stat().st_mtime)
        if need_build:
            sources = [(s, a.root.resolve() / s["repo"].split("/")[-1] / s.get("dir", "docs"))
                       for s in cfg["components"]]
            rc = build(cfg, sources, a.out, False, False, a.thumb_cache, a.jobs)
            if rc not in (0, 1):
                return rc
        serve(a.out, a.port, host=a.host, root=a.root)
        return 0

    if a.cmd == "is-cached":
        src = next((s for s in cfg["components"] if s["id"] == a.id), None)
        if not src:
            return 1
        skey = source_cache_key(cfg, src, a.commit)
        if _is_shard_cached(cfg, src, skey, HUB_ROOT / "_site"):
            return 0
        scache = (a.thumb_cache.parent / "sources" / skey) if skey else None
        if scache and (scache / "meta.json").is_file():
            try:
                meta = json.loads((scache / "meta.json").read_text())
                return 0 if all(e.get("catalog_item", {}).get("commit_date") for e in meta["entries"]) else 1
            except Exception:  # noqa: BLE001
                return 1
        return 1

    if a.cmd == "build":
        only = set(a.only.split(",")) if a.only else None
        sources = [(s, a.root.resolve() / s["repo"].split("/")[-1] / s.get("dir", "docs"))
                   for s in cfg["components"] if not only or s["id"] in only]
        rc = build(cfg, sources, a.out, a.link, a.strict, a.thumb_cache, a.jobs)
        if a.serve and rc in (0, 1):
            serve(a.out, a.serve, host=a.host, root=a.root)
        return rc

    docs = a.docs.resolve()
    cid = a.id
    native = docs / "hub" / "component.json"
    if not cid and native.is_file():
        cid = json.loads(native.read_text()).get("id")
    if not cid and (docs.parent / "hub" / "export.py").is_file():
        # the repository's own exporter knows its id: run it once to find out
        probe = load_export(None, docs, Report("probe"))
        if probe is not None:
            cid = probe.cid
            probe.close()
    if not cid:
        ap.error("pass --id (no docs/hub/component.json and no hub/export.py to read it from)")
    src = next((s for s in cfg["components"] if s["id"] == cid), {"id": cid, "repo": None, "dir": "docs"})

    if a.cmd == "validate":
        rep = Report(cid)
        ex = load_export(cid, docs, rep)
        if ex is None:
            rep.print(limit=300)
            print(f"[ERR] {cid}: export could not be loaded")
            return 1
        rc = 0
        try:
            subs = expand_manifest(ex, cid, rep)
            if rep.errors:
                rep.print(limit=300)
                print(f"[ERR] {cid}: manifest invalid")
                return 1
            for sub, group in subs:
                r2 = Report(sub.cid)
                if group is None and sub.comp.get("id") != cid:
                    r2.err(f'component.json id {sub.comp.get("id")!r} != {cid!r}')
                refs = validate(sub, r2, cfg.get("exclude", []))
                hosted = sum(sub.path(r).stat().st_size for r in refs.hosted if sub.path(r).is_file())
                r2.print(limit=300)
                if r2.errors:
                    print(f"[ERR] {sub.cid}: {len(r2.errors)} errors, {len(r2.warnings)} warnings")
                    rc = 1
                    continue
                npages = len(sub.comp.get("pages") or [])
                ndetail = sum(1 for d in sub.comp["designs"] if d.get("detail"))
                print(f"[OK] {sub.cid}{f' [{group}]' if group else ''}: {len(sub.comp['designs'])} designs ({ndetail} with detail docs), {npages} pages, "
                      f"{len(refs.hosted)} hosted files ({hosted / 1e6:.1f} MB) + {len(refs.gds)} layout thumbnails, "
                      f"{len(refs.repo)} repo-linked files, origin={sub.origin}, {len(r2.warnings)} warnings")
        finally:
            ex.close()
        return rc

    out = a.out or Path(tempfile.mkdtemp(prefix="hub-preview-"))
    src = dict(src, commit=git_head(docs))
    rc = build(cfg, [(src, docs)], out, link=True, strict=True, cache_dir=a.thumb_cache, jobs=a.jobs)
    if rc == 0 and not a.no_serve:
        serve(out, a.port)
    return rc


if __name__ == "__main__":
    sys.exit(main())
