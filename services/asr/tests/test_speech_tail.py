import unittest

from services.asr.speech_tail import RATE, tail_cut, noise_only, speech_context


class SpeechTailTests(unittest.TestCase):
    def test_noise_needs_unanimous_confidence_and_valid_padded_grid(self):
        self.assertTrue(noise_only(RATE, [0.002]*50, 0.04))
        for probs in ([], [0.0], [0.002]*49+[0.01], [0.0]*49+[float('nan')]):
            self.assertFalse(noise_only(RATE, probs, 0.04))
        self.assertFalse(noise_only(RATE//5, [0.0]*30, 0.04))

    def test_compress_only_confident_interior_silence(self):
        a,b = b'a'*64000,b'b'*64000
        pcm = a + bytes(128000) + b
        probs = [.9]*25+[.001]*50+[.8]*25
        onset=[]
        self.assertEqual(speech_context(pcm,probs,.04,onset),a+bytes(51200)+b)
        self.assertEqual(onset,[0])
        probs[50]=.011
        self.assertEqual(speech_context(pcm,probs,.04,[]),pcm)
        self.assertEqual(speech_context(pcm,probs[:20],.04,[]),pcm)

    def test_long_dictation_silence_requires_a_complete_unpadded_grid(self):
        for seconds in (4, 11, 16):
            count = seconds * 25
            self.assertTrue(noise_only(RATE*seconds, [0.002]*count, 0.04, padded=False))
            for probs in ([0.002]*(count-1)+[0.01], [0.002]*(count-1)+[0.8], [0.0]*(count-6)):
                self.assertFalse(noise_only(RATE*seconds, probs, 0.04, padded=False))

    def test_only_removes_the_final_gap_after_last_possible_speech(self):
        probs = [0.9] * 15 + [0.01] * 20 + [0.36] + [0.01] * 39
        edge = tail_cut(RATE * 3, probs, 0.04)
        self.assertEqual(edge, 27840)

    def test_keeps_short_pause_after_a_quiet_ending(self):
        probs = [0.9] * 15 + [0.01] * 24 + [0.36] + [0.01] * 10
        self.assertEqual(tail_cut(RATE * 2, probs, 0.04), RATE * 2)

    def test_uncertainty_invalid_grid_and_silence_use_original(self):
        for probs in ([], [0.03] * 50, [0.9] + [float('nan')] * 49, [0.9]):
            with self.subTest(probs=probs):
                self.assertEqual(tail_cut(RATE * 2, probs, 0.04), RATE * 2)
