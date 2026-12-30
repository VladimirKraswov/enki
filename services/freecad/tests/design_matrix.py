"""Run with FreeCAD Python. Regression matrix, not model performance."""
import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from collections import Counter
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from construct import generate, validate, Part
from design import FIELDS, plan, Constraint


def cases():
    for i in range(50):
        u,v=divmod(i,5)
        for family,values in [
            ('plate',(80+u*4,40+v*5,4+v,60+u*4,24+v*5,3+v)),
            ('sleeve',(20+2*u,12+v*4,10+u)),
            ('angle',(40+u*8,30+v*5,20+u,2+v)),
            ('tray',(65+u*4,35+v*3,20+u,1.6+0.2*v,2+v)),
            ('shaft',(15+u,55+v*8,22+u*2,8+v)),
            ('adapter',(120,105,108-u,92,82.5,81-v,45+u,4,4.5,2+v*0.1)),
        ]:
            yield family,dict(zip(FIELDS[family].split(),values))


def main(folder):
    folder.mkdir(exist_ok=False)
    done=Counter()
    # A geometrically valid model with the same size and volume but wrong pitch must fail.
    with TemporaryDirectory() as tmp:
        kind,mm=next(cases())
        root=Path(tmp)/'wrong'
        generate(root,kind,mm)
        try:
            validate(Part.read(str(root/'part.step')),plan(kind,{**mm,'pitch_x':mm['pitch_x']+1}))
        except Constraint as error:
            assert str(error)=='Blocked passage'
        else:
            raise AssertionError('Wrong pitch admitted')
    with (folder/'checks.jsonl').open('x') as stream:
        for i,(kind,mm) in enumerate(cases()):
            report=generate(folder/str(i),kind,mm)
            print(json.dumps(dict(id=i,**report)),file=stream,flush=True)
            done[kind]+=1
    assert done==Counter({key:50 for key in FIELDS})
    print(done)


if __name__=='__main__':
    main(Path(sys.argv[1]))
