"""Deterministic FreeCAD oracle; never evaluates input code or opens owner files."""
import argparse
import json
import math
import hashlib
from pathlib import Path

import FreeCAD as App
import Part
import Sketcher
import enki_cad
import engineering


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def part(doc, side, height, pitch, bore, opening):
    require(not doc.Objects, 'empty document required')
    require(all(math.isfinite(v) and 0.1<=v<=2000 for v in (side,height,pitch,bore)), 'dimension')
    require(opening == 0 or 0.1 <= opening <= 2000, 'opening')
    require(engineering.flange(side,pitch,opening or 0.01,bore,0.01)['meets_min_web'], 'edge or overlap')
    body = doc.addObject('PartDesign::Body', 'Plate')
    stock = body.newObject('PartDesign::AdditiveBox', 'Blank')
    stock.Length = stock.Width = side
    stock.Height = height
    doc.recompute()
    sketch = body.newObject('Sketcher::SketchObject', 'Pattern')
    V = App.Vector
    for x, y, d in holes(side, pitch, bore, opening):
        i = sketch.addGeometry(Part.Circle(V(x,y,0), V(0,0,1), d/2))
        sketch.addConstraint([Sketcher.Constraint('DistanceX',i,3,float(x)),
                              Sketcher.Constraint('DistanceY',i,3,float(y)),
                              Sketcher.Constraint('Diameter',i,float(d))])
    doc.recompute()
    pocket = body.newObject('PartDesign::Pocket', 'Drill')
    pocket.Profile = sketch
    pocket.Type = 'ThroughAll'
    pocket.Reversed = True
    doc.recompute()
    stock.Visibility = sketch.Visibility = False
    return body


def holes(side, pitch, bore, opening):
    c = side/2
    points = [(c+x*pitch/2,c+y*pitch/2,bore) for x in (-1,1) for y in (-1,1)]
    return points + ([(c,c,opening)] if opening else [])


def validate(shape, side, height, pitch, bore, opening):
    require(not shape.isNull() and shape.isValid() and len(shape.Solids)==1, 'solid')
    box = shape.BoundBox
    require(max(abs(a-b) for a,b in zip((box.XLength,box.YLength,box.ZLength),(side,side,height)))<1e-5,'bounds')
    area = side**2
    for x,y,d in holes(side,pitch,bore,opening):
        area -= math.pi*(d/2)**2
        core = Part.makeCylinder(d/2-0.001,height,App.Vector(x,y,0))
        require(abs(shape.common(core).Volume)<1e-6,'blocked passage')
    require(math.isclose(shape.Volume,area*height,rel_tol=1e-7),'volume')


def run(folder, spec):
    side, height, pitch, bore, opening = spec
    doc = App.newDocument('CadOracle')
    path = folder/'sample.FCStd'
    step = folder/'sample.step'
    try:
        body = part(doc,*spec)
        for t in (height, height+2, height):
            doc.Blank.Height = t
            doc.recompute()
            require(doc.Pattern.FullyConstrained,'sketch')
            require(enki_cad.check_solid(doc.Name,body.Name,[side,side,t],1e-5)['ok'],'feature')
            validate(body.Shape,side,t,pitch,bore,opening)
        doc.saveAs(str(path))
        body.Shape.exportStep(str(step))
    finally:
        App.closeDocument(doc.Name)
    reopened = App.openDocument(str(path))
    try:
        reopened.recompute()
        validate(reopened.Plate.Shape,*spec)
        require(reopened.Pattern.FullyConstrained,'reopened sketch')
        validate(Part.read(str(step)),*spec)
    finally:
        App.closeDocument(reopened.Name)


def dataset():
    # No task overlap with the benchmark. Variants, not distinct design families.
    for side in (52,56,64,72,78,84,96,104,112,128):
        for height in (2,3,4,6,10):
            for bore in (2.5,3,3.5,4,5):
                for opening in (0, side-18):
                    yield (side,height,side-12,bore,opening)


def cases():
    for side in (48,60,80,92,120):
        for height in (3,5,8):
            for opening in (0,side-16):
                yield (side,height,side-10,4,opening)


if __name__ == '__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('output',type=Path,help='New directory only')
    parser.add_argument('--dataset',action='store_true')
    parser.add_argument('--single',nargs=5,type=float,metavar=('SIDE','HEIGHT','PITCH','BORE','OPENING'))
    args=parser.parse_args()
    args.output.mkdir(mode=0o700,exist_ok=False)
    if args.single:
        run(args.output,args.single)
        print('VERIFIED_CAD_SAMPLE')
        raise SystemExit(0)
    with (args.output/'verified.jsonl').open('x') as out:
        for i,spec in enumerate(dataset() if args.dataset else cases()):
            folder=args.output/str(i)
            folder.mkdir()
            run(folder,spec)
            sizes=dict(zip(('side','height','pitch','bore','opening'),spec))
            prompt=('Квадратная пластина {side} мм, толщина {height} мм, четыре сквозных отверстия '
                    'Ø{bore} по квадрату с шагом {pitch} мм симметрично центру. ').format(**sizes)
            prompt+=f'Центральный проход Ø{spec[-1]} мм.' if spec[-1] else 'Без центрального прохода.'
            hashes={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in (folder/'sample.FCStd',folder/'sample.step')}
            print(json.dumps(dict(id=i,mm=sizes,prompt=prompt,sha256=hashes,split='synthetic' if args.dataset else 'bench',
                                  generator='bench.part',version=App.Version()[:3],kind='reference-not-inference'),ensure_ascii=False),file=out,flush=True)
