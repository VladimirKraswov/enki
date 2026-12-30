"""Offline reference lookup and dimensional checks. No RPC, network or user files."""
from __future__ import annotations
import json
import math
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent
LIBRARY = ROOT / 'cad-library.json'
if not LIBRARY.exists():
    LIBRARY = ROOT.parents[1] / 'src-tauri/resources/agent/src/policy/cad-library.json'


def words(text):
    return {w[:5] if re.fullmatch('[а-я]{6,}', w) else w
            for w in re.findall('[а-яa-z0-9]{2,}', text.lower().replace('ё', 'е'))}


def search(query, limit=4):
    if not 1 <= limit <= 8 or not 0 < len(query.strip()) <= 4000:
        raise ValueError('Expected a query of 1–4000 characters and limit 1–8')
    library = json.loads(LIBRARY.read_text(encoding='utf-8'))
    index = [words(key+' '+tags) for key, tags, _, _ in library]
    terms = words(query)
    weights = {w: math.log(1 + len(index)/sum(w in row for row in index))
               for w in terms.intersection(set.union(*index))}
    hits = [(sum(weights[w] for w in keys & terms), row)
            for keys, row in zip(index, library) if keys & terms]
    return [dict(id=key, text=text, source=source)
            for _, (key, _, text, source) in sorted(hits, key=lambda x: -x[0])[:limit]]


def flange(width, pitch, opening, hole, min_web):
    if not all(math.isfinite(n) and n > 0 for n in (width, pitch, opening, hole, min_web)):
        raise ValueError('All dimensions must be positive finite mm')
    edge = (width-pitch-hole)/2
    passage = math.hypot(pitch,pitch)/2 - (opening+hole)/2
    webs = dict(edge=edge, bore=passage, side=(width-opening)/2, adjacent=pitch-hole)
    return dict(centres_mm=[[x*pitch/2,y*pitch/2] for x in (-1,1) for y in (-1,1)],
                webs_mm=webs, meets_min_web=min(webs.values())>=min_web,
                scope='Square flange only. Check head, tool access and axial clearance separately.')


def fit(hole_min, hole_max, shaft_min, shaft_max):
    if not all(math.isfinite(n) and n>0 for n in (hole_min,hole_max,shaft_min,shaft_max)) or hole_min>hole_max or shaft_min>shaft_max:
        raise ValueError('Expected ordered, positive, finite limits in mm')
    low, high = hole_min-shaft_max, hole_max-shaft_min
    return dict(diametral_mm=[low, high], radial_mm=[low/2, high/2],
                fit='clearance' if low>0 else 'interference' if high<0 else 'transition-or-contact')
