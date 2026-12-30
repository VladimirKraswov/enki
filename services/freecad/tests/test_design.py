import sys
from pathlib import Path
import unittest
import math
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from design import plan,Constraint


class Design(unittest.TestCase):
    def test_limits(self):
        for spec in [dict(diameter=3,height=10),dict(diameter=3,height=10,bore=3),
                     dict(diameter=3,height=10,bore=True),dict(diameter=3,height=math.nan,bore=1),
                     dict(diameter=3,height=10,bore=1,path='/tmp/no')]:
            with self.assertRaises(Constraint):plan('sleeve',spec)
        with self.assertRaises(Constraint):plan('custom',{})

    def test_minimum_sections(self):
        for kind,mm in [('tray',dict(length=10,width=6,height=10,wall=3,floor=1)),
                        ('shaft',dict(diameter=12,height=10,shoulder_height=12,shoulder_diameter=20)),
                        ('angle',dict(length=50,width=5,height=10,wall=5)),
                        ('plate',dict(length=70,width=40,height=6,pitch_x=66,pitch_y=30,bore=5))]:
            with self.assertRaises(Constraint):plan(kind,mm)

    def test_adapter(self):
        spec=dict(side_a=120,pitch_a=105,opening_a=110,side_b=92,pitch_b=82.5,opening_b=80,height=50,flange=4,bore=4,wall=2)
        result=plan('adapter',spec)
        self.assertEqual(result['xyz_mm'],[120,120,50])
        self.assertEqual(len(result['passages']),9)
        for bad in [dict(heading=0),dict(height=8),dict(pitch_b=60),dict(wall=6),dict(opening_b=110)]:
            with self.assertRaises(Constraint):plan('adapter',{**spec,**bad})
