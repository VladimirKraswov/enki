"""Dimension-only reference records, millimetres. Never substitute for a production drawing."""
NOP='https://github.com/nophead/NopSCADlib/blob/7db2734fb6e4298f5840863b628861991e7d6c84/vitamins/'
BEARINGS={'624':(4,13,5),'686':(6,13,5),'608':(8,22,7),'6200':(10,30,9),'6201':(12,32,10)}
SCREWS={'M2':(.4,3.8,2),'M2.5':(.45,4.5,2.5),'M3':(.5,5.5,3),'M4':(.7,7,4),'M5':(.8,8.5,5),'M6':(1,10,6),'M8':(1.25,13,8)}


def records():
    for name,(d,D,b) in BEARINGS.items():
        yield dict(id=name,category='bearing',mm=dict(bore=d,diameter=D,width=b),source=NOP+'ball_bearings.scad',scope='CAD envelope only; not load rating or fit')
    for name,(p,dk,k) in SCREWS.items():
        yield dict(id='ISO4762-'+name,category='screw',mm=dict(thread=float(name[1:]),pitch=p,head_max=dk,head_height=k),source='https://github.com/shaise/FreeCAD_FastenersWB/blob/7e48c4e33ca441f99793f22a074e32de0906a168/FsData/iso4762def.csv',scope='FreeCAD Fasteners data, not a clearance drill table')
    for w,h,pitch in [(80,25,71.5),(80,38,71.5),(120,25,105)]:
        yield dict(id=f'fan{w}x{h}',category='fan',mm=dict(side=w,thickness=h,pitch=pitch),source=NOP+'fans.scad',interpretation=NOP+'fan.scad',scope='Generic pattern; pitch = twice centre offset. Confirm actual revision.')
    yield dict(id='RTX 4090 Founders Edition',category='gpu',mm=dict(length=304,height=137,thickness=61,additional_power_clearance=36),source='https://www.nvidia.com/en-us/geforce/graphics-cards/40-series/rtx-4090/',scope='NVIDIA reference envelope only; no hole coordinates, not AIB')
    yield dict(id='JST XH B2B-XH-A',category='connector',mm=dict(pitch=2.5,pcb_drill=1,pad_x=1.7,pad_y=2),source='https://github.com/KiCad/kicad-footprints/blob/7ebfa6b23cc292a56f751b7b5f4a0e12eeef69dd/Connector_JST.pretty/JST_XH_B2B-XH-A_1x02_P2.50mm_Vertical.kicad_mod',scope='2-pin vertical PCB footprint, not mating clearance')


def lookup(query):
    words=query.casefold().split()
    return [r for r in records() if all(w in (r['id']+' '+r['category']).casefold() for w in words)]
