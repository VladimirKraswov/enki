"""Closed CAD specifications. External inputs are dimensions, never code or paths."""
import math

FIELDS = {
    'plate': 'length width height pitch_x pitch_y bore',
    'sleeve': 'diameter height bore',
    'tray': 'length width height wall floor',
    'angle': 'length width height wall',
    'shaft': 'diameter height shoulder_diameter shoulder_height',
    'adapter': 'side_a pitch_a opening_a side_b pitch_b opening_b height flange bore wall',
}


class Constraint(ValueError):
    pass


def require(test, message):
    if not test:
        raise Constraint(message)


def plan(kind, mm):
    require(kind in FIELDS, 'Unknown family')
    required = FIELDS[kind].split()
    missing = sorted(set(required)-mm.keys())
    extra = sorted(mm.keys()-set(required))
    require(not missing and not extra, f'Missing: {missing}; unexpected: {extra}')
    for key, value in mm.items():
        require(type(value) in (float,int) and 0.1 <= value <= 2000, f'{key}: expected 0.1…2000 mm')
    p = mm.__getitem__
    h = p('height')
    holes = []
    if kind == 'plate':
        l,w,d = p('length'),p('width'),p('bore')
        for size, pitch in ((l,p('pitch_x')),(w,p('pitch_y'))):
            require(d < pitch < size-d, 'Holes overlap or break out: bore < pitch < size - bore required')
        holes = [(x*p('pitch_x')/2,y*p('pitch_y')/2,0,d,h) for x in (-1,1) for y in (-1,1)]
        volume = (l*w-math.pi*d*d)*h
    elif kind == 'sleeve':
        l=w=p('diameter')
        d=p('bore')
        require(l>d,'Bore must be smaller than outside diameter')
        volume=math.pi*(l*l-d*d)*h/4
        holes=[(0,0,0,d,h)]
    elif kind == 'tray':
        l,w,t,b=p('length'),p('width'),p('wall'),p('floor')
        require(min(l,w)>2*t and h>b,'Need an open cavity: 2·wall < min(length,width), floor < height')
        volume=l*w*h-(l-2*t)*(w-2*t)*(h-b)
    elif kind == 'angle':
        l,w,t=p('length'),p('width'),p('wall')
        require(t<min(w,h),'Wall must be thinner than both legs')
        volume=l*t*(h+w-t)
    elif kind == 'shaft':
        l=w=p('shoulder_diameter')
        d,b=p('diameter'),p('shoulder_height')
        require(d<l and b<h,'Shoulder must be wider than stem and shorter than total height')
        volume=math.pi*(l*l*b+d*d*(h-b))/4
    else:
        a,b,t,f,d=p('opening_a')/2,p('opening_b')/2,p('wall'),p('flange'),p('bore')
        require(h>2*f and a!=b,'Transition requires height > 2·flange and unequal openings')
        l=w=max(p('side_a'),p('side_b'))
        volume=math.pi*(h-2*f)*t*(a+b+t)
        for end,r,z in [('a',a,0),('b',b,h-f)]:
            s,q=p('side_'+end),p('pitch_'+end)
            require(d<q<s-d and r+t<s/2,'Flange '+end+': edge or rim conflict')
            require(q/math.sqrt(2)>r+t+d/2,'Flange '+end+': hole intersects duct wall')
            volume+=f*(s*s-math.pi*(r*r+d*d))
            holes.extend((x*q/2,y*q/2,z,d,f) for x in (-1,1) for y in (-1,1))
        holes.append((0,0,0,2*min(a,b),h))
    return dict(family=kind,mm=mm,xyz_mm=[l,w,h],volume_mm3=volume,passages=holes,
                limits='Geometry only. No strength, tool access, fit, airflow or manufacturing approval.')
