import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import engineering as e


class Engineering(unittest.TestCase):
    def test_terms_and_id(self):
        for query, key in [('переходник вентилятора 120 на 92','cooling/fan'),('ESP32 корпус','hardware/enclosure'),('подшипник вал','mechanics/fits')]:
            self.assertEqual(e.search(query,1)[0]['id'],key)
        cards=e.json.loads(e.LIBRARY.read_text(encoding='utf-8'))
        self.assertEqual(len({r[0] for r in cards}),len(cards))
        for key,_,text,source in cards:
            self.assertEqual(e.search(key,1)[0]['id'],key)
            self.assertTrue(text and source)
        self.assertEqual(e.search('погода'),[])

    def test_dimensions(self):
        self.assertEqual(e.fit(5,6,3,4)['radial_mm'],[0.5,1.5])
        self.assertEqual(e.fit(5,6,6,7)['fit'],'transition-or-contact')
        self.assertTrue(e.flange(120,105,110,4,2)['meets_min_web'])
        self.assertFalse(e.flange(120,80,110,5,1)['meets_min_web'])
        with self.assertRaises(ValueError):e.fit(5,4,1,2)
        with self.assertRaises(ValueError):e.flange(100,80,float('nan'),4,1)
