"""Acyclic rigid body hierarchy with a shared travel parameter. No arbitrary expressions."""
import csv
import hashlib
import itertools
import json
import math
from pathlib import Path
import sys
import FreeCAD as App
import Part
from assembly import world
from design import require
from catalog import BEARINGS


def number(x):
    return type(x) in (int,float) and math.isfinite(x) and abs(x)<=2000


def vector(v):
    return isinstance(v,list) and len(v)==3 and all(number(x) for x in v)


def geometry(row):
    kind=row['kind']
    dims=row['size']
    require(isinstance(dims,list) and all(number(v) and v>=0.1 for v in dims),'Invalid dimensions')
    if kind=='box' and len(dims)==3:
        x,y,z=dims
        return Part.makeBox(x,y,z,App.Vector(-x/2,-y/2,0))
    if kind=='pin' and len(dims)==2:
        return Part.makeCylinder(dims[0]/2,dims[1])
    if kind in BEARINGS and not dims:
        d,D,h=BEARINGS[kind]
    elif kind=='ring' and len(dims)==3:
        d,D,h=dims
    else: raise ValueError('Expected box, pin, ring or catalog bearing')
    require(d<D,'Ring bore cannot exceed outside diameter')
    return Part.makeCylinder(D/2,h).cut(Part.makeCylinder(d/2,h))


def inspect(doc,rows,steps):
    contacts=set()
    for i in range(steps+1):
        doc.Motion.Travel=i/steps
        doc.recompute()
        shapes=[]
        frames=[]
        for n,row in enumerate(rows):
            obj=doc.getObject('Piece'+str(n))
            s=world(obj)
            require(s.isValid() and len(s.Solids)==1,'Invalid shape')
            joint=row['joint']
            parent=frames[row['parent']] if row['parent']>=0 else App.Placement()
            travel=row['travel']*i/steps
            offset=App.Vector(*row['offset'])
            if joint=='slide':offset.z+=travel
            rotation=App.Rotation(App.Vector(0,0,1),travel if joint=='rotate' else 0)
            frame=parent.multiply(App.Placement(offset,rotation))
            frames.append(frame)
            expected=frame.multVec(App.Vector(*row['local']))
            require((s.Placement.Base-expected).Length<1e-5 and s.Placement.Rotation.isSame(frame.Rotation,1e-6),'Kinematic mismatch')
            shapes.append(s)
        for a,b in itertools.combinations(range(len(rows)),2):
            left,right=shapes[a],shapes[b]
            if not left.BoundBox.intersect(right.BoundBox):continue
            require(abs(left.common(right).Volume)<1e-6,f'Interference parts {a}/{b} at {i}/{steps}')
            if left.distToShape(right)[0]<1e-6:contacts.add((a,b))
    return sorted(contacts)


def build(rows,steps,root):
    require(type(steps) is int and 2<=steps<=24 and isinstance(rows,list) and 2<=len(rows)<=12,'Expected 2–12 parts, 2–24 steps')
    root.mkdir(mode=0o700,exist_ok=False)
    doc=App.newDocument('Mechanism')
    try:
        driver=doc.addObject('App::VarSet','Motion')
        driver.addProperty('App::PropertyFloat','Travel')
        frames=[]
        for i,row in enumerate(rows):
            require(isinstance(row,dict) and set(row)=={'kind','size','joint','parent','offset','local','travel'},'Missing or unknown fields')
            parent=row['parent'];joint=row['joint'];travel=row['travel']
            require(type(parent) is int and -1<=parent<i and (i or (parent==-1 and joint=='fixed')),'Invalid parent; first part is fixed')
            require(joint in ('fixed','rotate','slide') and number(travel) and (joint!='fixed' or travel==0),'Invalid joint')
            require(vector(row['offset']) and vector(row['local']),'Expected XYZ vectors')
            frame=(frames[parent].newObject if parent>=0 else doc.addObject)('App::Part','Joint'+str(i))
            frames.append(frame)
            frame.Placement=App.Placement(App.Vector(*row['offset']),App.Rotation())
            if joint=='rotate':frame.setExpression('Placement.Rotation.Angle',f'Motion.Travel * ({float(travel)} deg)')
            if joint=='slide':frame.setExpression('Placement.Base.z',f'{float(row["offset"][2])} mm + Motion.Travel * ({float(travel)} mm)')
            part=frame.newObject('Part::Feature','Piece'+str(i))
            part.Shape=geometry(row)
            part.Placement=App.Placement(App.Vector(*row['local']),App.Rotation())
        contacts=inspect(doc,rows,steps)
        driver.Travel=0
        doc.recompute()
        doc.saveAs(str(root/'assembly.FCStd'))
    finally:App.closeDocument(doc.Name)
    doc=App.openDocument(str(root/'assembly.FCStd'))
    try:
        require(contacts==inspect(doc,rows,steps),'Contact set changed on reopening')
        doc.Motion.Travel=0
        doc.recompute()
        parts=[world(doc.getObject('Piece'+str(i))) for i in range(len(rows))]
        Part.makeCompound(parts).exportStep(str(root/'assembly.step'))
        imported=Part.read(str(root/'assembly.step'))
        require(imported.isValid() and len(imported.Solids)==len(parts) and math.isclose(imported.Volume,sum(p.Volume for p in parts),rel_tol=1e-6),'STEP mismatch')
    finally:App.closeDocument(doc.Name)
    with (root/'bom.csv').open('x',newline='') as file:
        writer=csv.writer(file);writer.writerow(['part','kind','size_mm','joint','parent','quantity'])
        for i,row in enumerate(rows):writer.writerow([i,row['kind'],json.dumps(row['size']),row['joint'],row['parent'],1])
    report=dict(parts=rows,samples=steps+1,contacts=contacts,sha256={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in root.iterdir()},
                limits='Prescribed tree motion only. STEP at Travel=0. Discrete samples; not continuous collision proof, connectivity, dynamics or real fit.')
    (root/'report.json').write_text(json.dumps(report,indent=2))
    return report


if __name__=='__main__':
    data=json.load(sys.stdin)
    build(data['parts'],data['steps'],Path('result'))
