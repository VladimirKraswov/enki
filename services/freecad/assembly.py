"""Headless one-axis crank fixture. Geometry envelopes, not a bearing or thread simulation."""
import csv
import json
import hashlib
import itertools
import math
from pathlib import Path
import sys
import FreeCAD as App
import Part
from catalog import BEARINGS, SCREWS
from design import require
from analysis_cad import positive


def specification(bearing, screw, radius_mm, tool_diameter_mm, post_distance_mm, post_radius_mm, angle_deg):
    require(bearing in BEARINGS and screw in SCREWS, 'Select a catalog bearing and ISO4762 screw')
    positive(radius_mm,tool_diameter_mm,post_distance_mm,post_radius_mm)
    require(max(radius_mm,tool_diameter_mm,post_distance_mm,post_radius_mm)<=500 and math.isfinite(angle_deg) and 0<=angle_deg<=360, 'Unsupported dimensions or angle')
    shaft,outer,height=BEARINGS[bearing]
    pitch,cap,cap_h=SCREWS[screw]
    thread=float(screw[1:])
    require(radius_mm>outer/2+cap/2+1 and height>=thread,'Insufficient radial web or thread engagement')
    disc=radius_mm+cap/2+2
    require(post_distance_mm-post_radius_mm>disc,'Fixed post intersects swept rotor; dimensions need review')
    require(tool_diameter_mm>=cap,'Tool envelope must include screw head')
    return dict(shaft=shaft,outer=outer,height=height,disc=disc,thread=thread,pitch=pitch,cap=cap,cap_height=cap_h)


def world(obj):
    shape=obj.Shape.copy()
    shape.Placement=obj.getGlobalPlacement()
    return shape


def check(doc, cfg, sizes, hints):
    r=cfg['radius_mm']
    h=sizes['height']
    rotor=doc.Rotor
    objects=[doc.Support,doc.Bearing,doc.Wheel,doc.Fastener]
    poses=[]
    for angle in dict.fromkeys([cfg['angle_deg'],*hints,*range(0,360,30)]):
        rotor.Drive=angle
        doc.recompute()
        shapes=[world(o) for o in objects]
        require(all(s.isValid() and len(s.Solids)==1 for s in shapes),'Invalid body')
        for a,b in itertools.combinations(shapes,2):
            require(abs(a.common(b).Volume)<1e-5,'Component interference')
        p=shapes[-1].Solids[0].CenterOfMass
        require(abs(p.x-r*math.cos(math.radians(angle)))<1e-5 and abs(p.y-r*math.sin(math.radians(angle)))<1e-5,'Joint position mismatch')
        tool=Part.makeCylinder(cfg['tool_diameter_mm']/2,h+30,App.Vector(p.x,p.y,h+1))
        gap=tool.distToShape(shapes[0])[0]
        poses.append(dict(deg=angle,tool_clearance_mm=gap,accessible=gap>1e-5))
    allowed=[row for row in poses if row['accessible']]
    require(allowed,'No accessible pose; do not change part dimensions automatically')
    chosen=poses[0] if poses[0]['accessible'] else max(allowed,key=lambda row:(row['tool_clearance_mm'],row['deg'] in hints))
    rotor.Drive=chosen['deg']
    doc.recompute()
    # Axial insertion of each item from above at the chosen orientation.
    placed=[world(doc.Support)]
    for obj in objects[1:]:
        shape=world(obj)
        for dz in (2*h+20,h,1,0):
            moved=shape.copy()
            moved.translate(App.Vector(0,0,dz))
            for other in placed:
                require(abs(moved.common(other).Volume)<1e-5,'Blocked insertion')
        placed.append(shape)
    return poses,chosen


def build(cfg,root,hints=()):
    hints=[a for a in hints[:10] if type(a) in (int,float) and math.isfinite(a) and 0<=a<=360]
    sizes=specification(**cfg)
    root.mkdir(mode=0o700,exist_ok=False)
    doc=App.newDocument('Crank')
    h=sizes['height'];r=cfg['radius_mm'];d=cfg['post_distance_mm'];pr=cfg['post_radius_mm']
    def cylinder(radius,z,length,x=0):return Part.makeCylinder(radius,length,App.Vector(x,0,z))
    def component(parent,name,shape):
        obj=parent.newObject('Part::Feature',name)
        obj.Shape=shape
    try:
        fixed=doc.addObject('App::Part','Fixed')
        rotor=doc.addObject('App::Part','Rotor')
        rotor.addProperty('App::PropertyAngle','Drive','Revolute')
        rotor.setExpression('Placement.Rotation.Angle','Drive')
        support=cylinder(d+pr+3,-4,4).fuse(cylinder(sizes['shaft']/2,0,h+1)).fuse(cylinder(pr,0,2*h+12,d))
        component(fixed,'Support',support)
        component(fixed,'Bearing',cylinder(sizes['outer']/2,1,h).cut(cylinder(sizes['shaft']/2,1,h)))
        wheel=cylinder(sizes['disc'],1,h).cut(cylinder(sizes['outer']/2,1,h)).cut(cylinder(sizes['thread']/2,1,h,r))
        component(rotor,'Wheel',wheel)
        component(rotor,'Fastener',cylinder(sizes['thread']/2,1,h,r).fuse(cylinder(sizes['cap']/2,h+1,sizes['cap_height'],r)))
        doc.recompute()
        poses,selected=check(doc,cfg,sizes,hints)
        doc.saveAs(str(root/'assembly.FCStd'))
    finally:
        App.closeDocument(doc.Name)
    doc=App.openDocument(str(root/'assembly.FCStd'))
    try:
        require(abs(doc.Rotor.Drive.Value-selected['deg'])<1e-6,'Lost drive angle')
        _,again=check(doc,cfg,sizes,hints)
        require(again['deg']==selected['deg'],'Reopen failed')
        parts=[world(obj) for obj in [doc.Support,doc.Bearing,doc.Wheel,doc.Fastener]]
        Part.makeCompound(parts).exportStep(str(root/'assembly.step'))
        imported=Part.read(str(root/'assembly.step'))
        require(imported.isValid() and len(imported.Solids)==4 and math.isclose(imported.Volume,sum(s.Volume for s in parts),rel_tol=1e-6),'STEP round trip failed')
    finally:
        App.closeDocument(doc.Name)
    with (root/'bom.csv').open('x',newline='') as stream:
        table=csv.writer(stream);table.writerow(['sequence','part','description','quantity'])
        table.writerows([(1,'Support','custom integral shaft and post',1),(2,'Bearing',cfg['bearing'],1),(3,'Wheel','custom rotor',1),(4,'Fastener',f"ISO4762 {cfg['screw']} nominal engagement {h} mm",1)])
    result=dict(input=cfg,dimensions=sizes,poses=poses,assembly_pose=selected,
                repaired=not poses[0]['accessible'],revalidated_hint=selected['deg'] in hints,mates=['Support/Bearing coaxial Z','Bearing/Wheel concentric Z, axial offset 1 mm','Wheel/Fastener rigid eccentric offset'],
                limits='Envelope study: nominal contacts, virtual revolute joint, no thread helix, retention, load, real fits or spacer design. Discrete insertion and tool checks. STEP is static.',
                sha256={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in root.iterdir()})
    (root/'report.json').write_text(json.dumps(result,indent=2))
    return result


if __name__=='__main__':
    data=json.load(sys.stdin)
    build(data['spec'],Path('result'),data['hints'])
