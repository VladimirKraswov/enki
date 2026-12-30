"""Trusted headless builder. No macros, model-supplied expressions or external documents."""
import hashlib
import json
import math
from pathlib import Path
import sys
import FreeCAD as App
import Part
import Mesh
import MeshPart
from design import plan, require, FIELDS


def construct(doc, kind, mm):
    plan(kind,mm)
    sheet=doc.addObject('Spreadsheet::Sheet','Dimensions')
    for i,key in enumerate(FIELDS[kind].split(),1):
        sheet.set('A'+str(i),key)
        cell='B'+str(i)
        sheet.set(cell,format(mm[key],'.12g')+' mm')
        sheet.setAlias(cell,'dim_'+key)
    doc.recompute()
    body=doc.addObject('PartDesign::Body','Product')
    def add(name, primitive, x=None,y=None,z=None,**dims):
        feature=body.newObject('PartDesign::'+primitive,name)
        for prop,expression in list(dims.items())+[('Placement.Base.x',x),('Placement.Base.y',y),('Placement.Base.z',z)]:
            if expression is not None:
                feature.setExpression(prop,expression.replace('@','Dimensions.dim_'))
        doc.recompute()
        require('Invalid' not in feature.State and not feature.Shape.isNull(), 'Invalid operation: '+name)
        return feature
    def box(name,l,w,h,z=None):
        add(name,'AdditiveBox','-'+l+'/2','-'+w+'/2',z,Length=l,Width=w,Height=h)
    def drill(px,py,h,z=None):
        for x in ('-',''):
            for y in ('-',''):
                add('Drill','SubtractiveCylinder',x+px+'/2',y+py+'/2',z,Radius='@bore/2',Height=h)
    if kind=='plate':
        box('Stock','@length','@width','@height')
        drill('@pitch_x','@pitch_y','@height')
    elif kind=='sleeve':
        add('Stock','AdditiveCylinder',Radius='@diameter/2',Height='@height')
        add('Through','SubtractiveCylinder',Radius='@bore/2',Height='@height')
    elif kind=='tray':
        box('Stock','@length','@width','@height')
        add('Cavity','SubtractiveBox','-@length/2+@wall','-@width/2+@wall','@floor',
            Length='@length-2*@wall',Width='@width-2*@wall',Height='@height-@floor')
    elif kind=='angle':
        box('Base','@length','@width','@wall')
        add('Upright','AdditiveBox','-@length/2','-@width/2','@wall',Length='@length',Width='@wall',Height='@height-@wall')
    elif kind=='shaft':
        add('Shoulder','AdditiveCylinder',Radius='@shoulder_diameter/2',Height='@shoulder_height')
        add('Stem','AdditiveCylinder',z='@shoulder_height',Radius='@diameter/2',Height='@height-@shoulder_height')
    else:
        box('Inlet','@side_a','@side_a','@flange')
        drill('@pitch_a','@pitch_a','@flange')
        add('InletBore','SubtractiveCylinder',Radius='@opening_a/2',Height='@flange')
        add('Outside','AdditiveCone',z='@flange',Radius1='@opening_a/2+@wall',Radius2='@opening_b/2+@wall',Height='@height-2*@flange')
        add('Inside','SubtractiveCone',z='@flange',Radius1='@opening_a/2',Radius2='@opening_b/2',Height='@height-2*@flange')
        box('Outlet','@side_b','@side_b','@flange','@height-@flange')
        drill('@pitch_b','@pitch_b','@flange','@height-@flange')
        add('OutletBore','SubtractiveCylinder',z='@height-@flange',Radius='@opening_b/2',Height='@flange')
    for obj in body.Group:
        obj.Visibility = obj.Name == body.Tip.Name
    doc.recompute()
    return body


def validate(shape,spec):
    require(not shape.isNull() and shape.isValid() and len(shape.Solids)==1,'Invalid solid')
    b=shape.BoundBox
    l,w,h=spec['xyz_mm']
    require(max(abs(v-e) for v,e in zip([b.XMin,b.YMin,b.ZMin,b.XMax,b.YMax,b.ZMax],[-l/2,-w/2,0,l/2,w/2,h]))<1e-4,'Bounds or origin')
    require(math.isclose(shape.Volume,spec['volume_mm3'],rel_tol=1e-6),'Volume mismatch')
    for x,y,z,d,t in spec['passages']:
        core=Part.makeCylinder(d/2-0.001,t,App.Vector(x,y,z))
        require(abs(shape.common(core).Volume)<1e-6,'Blocked passage')
    return dict(volume_mm3=shape.Volume,area_mm2=shape.Area,solids=1,passages=len(spec['passages']))


def generate(root,kind,mm):
    spec=plan(kind,mm)
    root.mkdir(mode=0o700,exist_ok=False)
    fc,step,stl=[root/('part.'+ext) for ext in ('FCStd','step','stl')]
    doc=App.newDocument('Engineering')
    try:
        body=construct(doc,kind,mm)
        report=validate(body.Shape,spec)
        doc.saveAs(str(fc))
    finally:
        App.closeDocument(doc.Name)
    doc=App.openDocument(str(fc))
    try:
        doc.recompute()
        validate(doc.Product.Shape,spec)
        cell='B'+str(1+FIELDS[kind].split().index('height'))
        for h in (mm['height']+1 if mm['height']<1999 else mm['height']-0.01,mm['height']):
            doc.Dimensions.set(cell,format(h,'.12g')+' mm')
            doc.recompute()
            validate(doc.Product.Shape,plan(kind,{**mm,'height':h}))
        shape=doc.Product.Shape
        shape.exportStep(str(step))
        validate(Part.read(str(step)),spec)
        mesh=MeshPart.meshFromShape(Shape=shape,LinearDeflection=0.02,AngularDeflection=0.1,Relative=False)
        mesh.write(str(stl))
        loaded=Mesh.Mesh(str(stl))
        require(loaded.isSolid() and loaded.countComponents()==1 and math.isclose(loaded.Volume,shape.Volume,rel_tol=0.005),'STL not closed or volume mismatch')
        report.update(stl_volume_mm3=loaded.Volume,rebuild=True,step=True,fcstd=True)
    finally:
        App.closeDocument(doc.Name)
    result=dict(spec=spec,checks=report,sha256={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in (fc,step,stl)})
    (root/'report.json').write_text(json.dumps(result,ensure_ascii=False,indent=2))
    return result


if __name__=='__main__':
    request=json.load(sys.stdin)
    generate(Path('result'),request['family'],request['mm'])
